import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ArrowDownToLine, CheckCircle2, Clock3, RefreshCw } from 'lucide-react';
import { BridgeError, directArc, fundingRoute, testnetRoutes, type FundingAction, type FundingRecord } from '@gotty/bridge';
import type { HistoryEntry, MidenSession, ProvingMode } from '@gotty/miden';
import { formatUnits, type Hex } from 'viem';
import { describeError, ErrorMessage, Modal } from '../ui/shared.tsx';
import { archiveFunding, archives, fundingKey, hasFunding, loadFunding, readFunding, restoreFunding, saveFunding, withFundingPrompt } from './record.ts';
import { actions, Routes, sourceAmount, Terms } from './terms.tsx';
import { matchesClaim, providerFor, reopenClaim, trackFunding, type FundingStatus } from './track.ts';
import { FundingAccessRequired, fundingWallet, type FundingWallet } from './wallet.ts';

type Props = {
  wallet: MidenSession<ProvingMode>;
  binding: FundingWallet;
  balance: bigint;
  open: boolean;
  paused: boolean;
  canClaim: boolean;
  history?: readonly HistoryEntry[];
  error?: string;
  show: () => void;
  close: () => void;
  claim: (noteId: string, amount: bigint, faucetId: string) => void;
};

export default function FundAccount({ wallet, binding, balance, open, paused, canClaim, history, error, show, close, claim }: Props) {
  const sender = binding.selected.address;
  const key = fundingKey(sender, wallet.id);
  const [selection, select] = useState<string>(directArc.id);
  const [amount, setAmount] = useState('');
  const [archiving, setArchiving] = useState<string>();
  const [hash, setHash] = useState('');
  const [tracked, setStatus] = useState<FundingStatus>();
  const [failure, setFailure] = useState<string | FundingAccessRequired>('');
  const [unreadable, setUnreadable] = useState<string>();
  const [checkError, setCheckError] = useState('');
  const [busy, setBusy] = useState('');
  const [gas, setGas] = useState<{ fee: bigint; finish: (approved: boolean) => void }>();
  const [revision, setRevision] = useState(0);
  const running = useRef(false);
  const [lifetime] = useState(() => new AbortController());
  useEffect(() => () => lifetime.abort(), [lifetime]);
  const refresh = () => setRevision(n => n + 1);
  const pending = hasFunding(key);
  // Another host can claim the note without writing a local operation handle.
  // History can prevent a repeat prompt, but cannot supply a missing receipt.
  const status = tracked?.noteId && ['delivered', 'claimExpired', 'replaced'].includes(tracked.step) &&
    history?.some(entry => matchesClaim(entry, tracked))
    ? { ...tracked, step: 'inHistory' as const,
      message: 'Your Miden history shows this note was claimed. Check the transaction in the app that claimed it, then archive this transfer.' }
    : tracked;
  const transfer = status?.transfer;
  const route = fundingRoute(transfer?.route ?? selection);
  const arc = route.id === directArc.id;
  const feeMissing = route.faucetId !== wallet.tokenId && balance === 0n;

  // Reopening, polling and account recovery never enter the wallet submission path.
  useEffect(() => {
    if (busy || paused) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([wallet.signal, controller.signal]);
    let timer: number | undefined;
    async function read() {
      let repeat = true;
      let checkpoint: Awaited<ReturnType<typeof readFunding>>;
      try {
        checkpoint = await readFunding(sender, wallet.id);
        if (signal.aborted || running.current) return;
        setUnreadable(checkpoint && !checkpoint.saved ? checkpoint.raw : undefined);
        if (!checkpoint?.saved) {
          setStatus(undefined);
          setCheckError(checkpoint ? 'This version cannot read this saved transfer. Keep the original transaction and check your wallet before funding again.' : '');
          return;
        }
        const next = await trackFunding(wallet, checkpoint.saved.transfer, signal);
        if (signal.aborted || running.current) return;
        setStatus(next);
        setCheckError('');
        repeat = ['pending', 'claiming', 'allocate', 'resumeRecovery'].includes(next.step);
      } catch {
        if (signal.aborted || running.current) return;
        const saved = checkpoint?.saved;
        setStatus(saved && { step: 'unverified', transfer: saved.transfer, ...saved.evidence, message: 'Showing your saved transfer.' });
        setCheckError('Could not verify the saved transfer. Keep the original transaction and check again.');
      }
      if (!signal.aborted && repeat) timer = window.setTimeout(() => void read(), 6_000);
    }
    void read();
    window.addEventListener('storage', event => { if (!event.key || event.key.startsWith(key)) refresh(); }, { signal });
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [sender, key, wallet, revision, paused, busy]);

  async function run(label: string, action: (signal: AbortSignal) => Promise<void>) {
    if (running.current || paused) return;
    const signal = AbortSignal.any([lifetime.signal, wallet.signal]);
    running.current = true;
    setBusy(label);
    setFailure('');
    try {
      signal.throwIfAborted();
      await action(signal);
    } catch (reason) {
      if (!signal.aborted) setFailure(reason instanceof FundingAccessRequired ? reason : reason instanceof BridgeError ? reason.message :
        describeError(reason, 'Could not complete the request. Check the original transaction in your wallet.'));
    } finally {
      running.current = false;
      if (!signal.aborted) { setBusy(''); refresh(); }
    }
  }

  function review(event: FormEvent) {
    event.preventDefault();
    void run('Checking the route…', async signal => {
      if (wallet.tokenId !== directArc.faucetId || feeMissing) throw new BridgeError('Fund this Testnet account with USDCx first.');
      const input = { route: route.id, sender, recipient: wallet.id, amount: sourceAmount(amount, route) };
      const provider = await providerFor(route.id);
      const draft = await provider.quote(input, signal);
      const next = await provider.check(draft, signal);
      signal.throwIfAborted();
      if (!['approve', 'reset', 'disable', 'deposit'].includes(next.step)) throw new BridgeError(next.message);
      await saveFunding(key, next.transfer, null);
      setStatus(next);
    });
  }

  function submit(original: FundingRecord, action: FundingAction) {
    void run(action === 'allocate' ? 'Submitting to Epoch…' : action === 'resumeRecovery' ? 'Checking the lock…' : 'Waiting for your wallet…', async signal => {
      const current = await loadFunding(sender, wallet.id);
      if (JSON.stringify(current) !== JSON.stringify(original)) {
        throw new BridgeError('This deposit changed in another tab. Check its status again.');
      }
      const confirmGas = (fee: bigint) => new Promise<void>((resolve, reject) => {
        signal.throwIfAborted();
        const cancel = () => finish(false);
        function finish(approved: boolean) {
          signal.removeEventListener('abort', cancel);
          setGas(undefined);
          if (approved) resolve();
          else reject(new BridgeError('Wallet request canceled.'));
        }
        signal.addEventListener('abort', cancel, { once: true });
        setGas({ fee, finish });
      });
      const provider = await providerFor(original.route);
      const updated = await withFundingPrompt(key, () => provider.submit(original, action, {
        ...fundingWallet(binding, route, BigInt(original.amount), confirmGas), signal,
        save: (next, previous) => saveFunding(key, next, previous),
      }));
      setStatus({ transfer: updated, step: 'pending', ...provider.evidence(updated), message: 'Checking your transaction…' });
    });
  }

  const disabled = Boolean(busy || paused);
  const step = status?.step;
  const action = step && Object.hasOwn(actions, step) ? step as FundingAction : undefined;
  const done = step === 'claimed';
  const summary = transfer && formatUnits(BigInt(transfer.amount), route.decimals) + ' ' + route.symbol;
  const title = done ? 'Account funded' : step === 'delivered' ? 'Ready to claim' : unreadable !== undefined ? 'Saved deposit' : route.chain.name + ' deposit';
  const editable = step === 'disable' || step === 'approve' || step === 'deposit' || step === 'reset' || step === 'expired';
  const archive = step && ['pending', 'claiming', 'unverified', 'delivered', 'claimExpired', 'replaced', 'inHistory'].includes(step);
  // Agglayer advances its scan cursor while the same exit is pending. Keep
  // the dialog open for that exit. The write still compares the full record.
  const archiveTarget = archive ? transfer : unreadable;
  const archiveId = transfer && route.provider === 'agglayer' && status?.sourceHash
    ? JSON.stringify([key, route.id, transfer.amount, status.sourceHash]) : JSON.stringify(archiveTarget);
  const confirming = archiving !== undefined && archiving === archiveId;
  function finish() {
    if (!transfer) return;
    void run('Updating…', async () => {
      await withFundingPrompt(key, () => saveFunding(key, null, transfer));
      setStatus(undefined);
      select(route.id);
      setAmount('');
      setHash('');
      if (!editable) close();
    });
  }
  if (!open) return pending ? <div className={'notice fund-summary ' + (done ? 'success' : 'info')} role="status">
    {done ? <CheckCircle2 size={18} /> : <Clock3 size={18} />}
    <span>{title}{summary && ' · ' + summary}{(checkError || status) && ' · ' + (checkError || status?.message)}</span>
    <button className="button secondary small notice-link" disabled={disabled} onClick={show}>View deposit</button>
  </div> : null;

  return <Modal title="Fund account" onClose={disabled ? undefined : close}>
    <div className="form-stack funding">
      {(!pending || status) && <Routes route={route} disabled={disabled} select={pending ? undefined : id => {
        select(id); setFailure(''); setAmount('');
      }} />}
      {!status && !pending && <form className="form-stack" onSubmit={review}>
        <label>Amount ({route.symbol})<input autoFocus inputMode="decimal" autoComplete="off" placeholder="0.00"
          value={amount} onChange={event => setAmount(event.target.value)} required disabled={disabled} /></label>
        <p>{arc ? 'Circle xReserve creates a public note. Leave some USDC for Arc gas.' :
          route.provider === 'xreserve' ? 'Circle forwards USDC via Arc. You’ll review the forwarding fee before signing.' :
          route.provider === 'epoch' ? 'Epoch locks your tokens on Sepolia. Submit to the solver after the deposit confirms.' :
          'Agglayer creates a public note. Use up to eight decimal places.'}
          {!arc && ' Leave some ETH for gas.'} You’ll review the Miden fee when you claim.</p>
        <button className="button primary" disabled={disabled || feeMissing}><ArrowDownToLine size={17} /> Review deposit</button>
      </form>}
      {!pending && !status && archives(key).map(item => {
        const previous = testnetRoutes.find(r => r.id === item.route);
        return previous && <button className="button secondary" key={item.id} disabled={disabled}
          onClick={() => void run('Resuming deposit…', signal => restoreFunding(sender, wallet.id, item, signal))}>
          Resume {previous.chain.name} {previous.symbol} · {new Date(item.time).toLocaleString()}
        </button>;
      })}
      {feeMissing && (!pending || editable) && <p className="notice info">Fund USDCx through Circle first to cover Miden claim fees.</p>}
      {!status && pending && !checkError && <p role="status">Checking your saved deposit…</p>}
      {transfer && status && <>
        <Terms route={route} status={status} address={wallet.address} gas={gas?.fee} />
        <p role="status" className={done ? 'notice success' : 'notice info'}>{status.message}</p>
        {status.recoverHash && <>
          <p className="muted">If your wallet sped up the transaction, enter the confirmed replacement hash.</p>
          <label>Original {arc ? 'Arc' : route.chain.name} transaction hash<input value={hash} placeholder="0x…" disabled={disabled}
            onChange={event => setHash(event.target.value.trim())} /></label>
          <button className="button secondary" disabled={disabled || !hash}
            onClick={() => void run('Checking transaction…', async signal => {
              setStatus(await trackFunding(wallet, transfer, signal, hash as Hex));
              setHash('');
            })}>Recover from hash</button>
        </>}
        {editable && route.token && step !== 'approve' && <p className="muted">Editing leaves any existing token allowance in place.</p>}
        {gas && action && <div className="modal-actions">
          <button className="button secondary" onClick={() => gas.finish(false)}>Cancel</button>
          <button className="button primary" onClick={() => gas.finish(true)}>{actions[action][1]}</button>
        </div>}
        {(editable || action) && !gas && <div className="modal-actions">
          {editable && <button className="button secondary" disabled={disabled} onClick={finish}>
            {step === 'expired' ? 'New quote' : 'Edit amount'}</button>}
          {action && <button className="button primary" disabled={disabled || (editable && feeMissing)} onClick={() => submit(transfer, action)}>
            {actions[action][0]}{(action === 'approve' || action === 'deposit') && ' ' + route.symbol}</button>}
        </div>}
        {!confirming && step === 'delivered' && status.noteId && <button className="button primary" disabled={disabled || !canClaim}
          onClick={() => claim(status.noteId!, BigInt(transfer.output), route.faucetId)}>Review claim</button>}
        {!confirming && (step === 'claimExpired' || step === 'replaced') && status.noteId && <button className="button primary" disabled={disabled || !canClaim}
          onClick={() => void run('Checking the previous claim…', async signal => {
            await reopenClaim(wallet, transfer, status.noteId!, signal);
            claim(status.noteId!, BigInt(transfer.output), route.faucetId);
          })}>Review new claim</button>}
        {step === 'settled' && <p>Check the issuer and amount in Notes to claim. Closing tracking clears this deposit from this browser.</p>}
        {(done || step === 'reverted' || step === 'refunded' || step === 'settled') &&
          <button className="button primary" disabled={disabled} onClick={finish}>{step === 'settled' ? 'Close tracking' : 'Done'}</button>}
      </>}
        {archiveTarget !== undefined && (confirming ? <>
          <p className="notice info">Archiving does not cancel the original transfer. It may still complete. Check your wallet before funding again. {unreadable !== undefined
            ? 'The original data stays in this browser. This version cannot resume it.'
            : 'Resume this record from Fund account.'}</p>
          <div className="modal-actions">
            <button className="button secondary" disabled={disabled} onClick={() => setArchiving(undefined)}>Keep tracking</button>
            <button className="button primary" disabled={disabled} onClick={() => void run('Archiving…', async signal => {
              await archiveFunding(key, archiveTarget, signal);
              setUnreadable(undefined);
              setStatus(undefined); setArchiving(undefined); setHash(''); setAmount(''); setCheckError('');
            })}>Confirm archive</button>
          </div>
        </> : <button className="text-button" disabled={disabled} onClick={() => setArchiving(archiveId)}>Archive transfer</button>)}
      {busy && !gas && <p role="status"><RefreshCw className="rotating" size={16} /> {busy}</p>}
      {(failure || error || checkError) && <ErrorMessage>
        {error || (failure instanceof FundingAccessRequired ? failure.message : failure) || checkError}
      </ErrorMessage>}
      {failure instanceof FundingAccessRequired && action && <button className="button secondary" disabled={disabled}
        onClick={() => void run('Checking wallet access…', async signal => {
          await withFundingPrompt(key, () => failure.requestAccess(signal));
        })}>Review wallet access</button>}
      {pending && !done && <button className="text-button" disabled={disabled} onClick={() => { setFailure(''); refresh(); }}>Check status</button>}
      <p className="muted">This browser saves your progress. Reconnect the same wallet and Miden account after a reload.</p>
    </div>
  </Modal>;
}
