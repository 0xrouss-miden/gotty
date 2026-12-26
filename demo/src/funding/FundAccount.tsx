import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ArrowDownToLine, ArrowRight, CheckCircle2, Clock3, ExternalLink, RefreshCw } from 'lucide-react';
import { arcRoute, arcTestnet, BridgeError, prepareArcDeposit, type ArcStep, type ArcTransfer } from '@gotty/bridge';
import { formatAmount, parseAmount, type MidenSession, type ProvingMode } from '@gotty/miden';
import { formatEther, type Hex } from 'viem';
import { explorerUrl } from '../config.ts';
import { describeError, ErrorMessage, Modal } from '../ui/shared.tsx';
import { fundingKey, hasFunding, saveFunding } from './record.ts';
import { bridge, loadFunding, reopenClaim, trackFunding, type FundingStatus } from './track.ts';
import { arcWallet, type FundingWallet } from './wallet.ts';

type Props = {
  wallet: MidenSession<ProvingMode>;
  binding: FundingWallet;
  open: boolean;
  paused: boolean;
  canClaim: boolean;
  error?: string;
  show: () => void;
  close: () => void;
  claim: (noteId: string, amount: bigint) => void;
};

const messages: Record<FundingStatus['step'], string> = {
  unverified: 'Showing the saved transfer. Its current status is unavailable.',
  approve: 'Approve the exact amount of USDC for Circle xReserve. The deposit is a separate transaction.',
  approving: 'Waiting for the original USDC approval on Arc.',
  deposit: 'Your USDC allowance covers this deposit. Confirm it on Arc Testnet.',
  depositing: 'Checking the original deposit on Arc. Do not send another deposit.',
  attesting: 'Arc confirmed the deposit. Waiting for Circle’s attestation.',
  delivering: 'Circle attested the deposit. Waiting for the exact USDCx note on Miden.',
  delivered: 'Your USDCx note arrived. Review and claim it to make the funds spendable.',
  claiming: 'Checking the original claim. An exact transaction and block are required.',
  claimed: 'Your USDCx claim is confirmed. The Miden fee is deducted from the balance.',
  expired: 'The original claim expired. Check your notes and activity before reviewing another claim.',
  replaced: 'Another operation replaced the claim. Check your notes and activity.',
  reverted: 'Arc reverted this transaction. No deposit was completed.',
};

function ArcLink({ hash, children }: { hash: string; children: string }) {
  return <a target="_blank" rel="noreferrer" href={arcTestnet.blockExplorers.default.url + '/tx/' + hash}>
    {children} <ExternalLink size={14} /></a>;
}

export default function FundAccount({ wallet, binding, open, paused, canClaim, error, show, close, claim }: Props) {
  const sender = binding.selected.address;
  const key = fundingKey(sender, wallet.id);
  const [amount, setAmount] = useState('');
  const [hash, setHash] = useState('');
  const [status, setStatus] = useState<FundingStatus>();
  const [failure, setFailure] = useState('');
  const [checkError, setCheckError] = useState('');
  const [busy, setBusy] = useState('');
  const [gas, setGas] = useState<{ fee: bigint; finish: (approved: boolean) => void }>();
  const [revision, setRevision] = useState(0);
  const running = useRef(false);
  const [lifetime] = useState(() => new AbortController());
  useEffect(() => () => lifetime.abort(), [lifetime]);
  const refresh = () => setRevision(n => n + 1);
  const pending = hasFunding(key);

  // Reopening, polling and account recovery never enter the wallet submission path.
  useEffect(() => {
    if (busy || paused) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([wallet.signal, controller.signal]);
    let timer: number | undefined;
    async function read() {
      let repeat = true;
      let saved: ArcTransfer | undefined;
      try {
        saved = loadFunding(sender, wallet.id);
        if (!saved) { setStatus(undefined); setCheckError(''); return; }
        const next = await trackFunding(wallet, saved, signal);
        if (signal.aborted || running.current) return;
        setStatus(next);
        setCheckError('');
        repeat = ['approving', 'depositing', 'attesting', 'delivering', 'claiming'].includes(next.step);
      } catch {
        if (signal.aborted || running.current) return;
        const transfer = saved;
        setStatus(previous => {
          if (!transfer) return;
          if (JSON.stringify(previous?.transfer) === JSON.stringify(transfer)) return previous;
          return { step: 'unverified', transfer };
        });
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
      if (!signal.aborted) setFailure(reason instanceof BridgeError ? reason.message :
        describeError(reason, 'Could not complete the check. Review the saved status and your Arc wallet before continuing.'));
    } finally {
      running.current = false;
      if (!signal.aborted) setBusy('');
    }
  }

  function review(event: FormEvent) {
    event.preventDefault();
    void run('Checking Arc…', async signal => {
      if (wallet.tokenId !== arcRoute.faucetId) throw new BridgeError('This session uses another fee asset.');
      const transfer = prepareArcDeposit({ sender, recipient: wallet.id, amount: parseAmount(amount) });
      const next = await bridge.check(transfer, signal);
      await saveFunding(key, transfer, null);
      setStatus(next);
    });
  }

  function submit(transfer: ArcTransfer, step: ArcStep) {
    void run('Waiting for your wallet…', async signal => {
      if (JSON.stringify(loadFunding(sender, wallet.id)) !== JSON.stringify(transfer)) {
        throw new BridgeError('This deposit changed in another tab. Check its status again.');
      }
      const confirmGas = (fee: bigint) => new Promise<void>((resolve, reject) => {
        const cancel = () => finish(false);
        function finish(approved: boolean) {
          signal.removeEventListener('abort', cancel);
          setGas(undefined);
          if (approved) resolve();
          else reject(new BridgeError('Arc request canceled.'));
        }
        signal.addEventListener('abort', cancel, { once: true });
        setGas({ fee, finish });
      });
      const updated = await bridge.submit(transfer, step, {
        ...arcWallet(binding, BigInt(transfer.amount), confirmGas), signal, save: (next, previous) => saveFunding(key, next, previous),
      });
      setStatus({ transfer: updated, step: step === 'approve' ? 'approving' : 'depositing' });
    });
  }

  const disabled = Boolean(busy || paused);
  const done = status?.step === 'claimed';
  const transfer = status?.transfer;
  const step = status?.step;
  const summary = transfer && formatAmount(BigInt(transfer.amount));
  const title = done ? 'Account funded' : step === 'delivered' ? 'Ready to claim' : 'Arc Testnet deposit';
  const editable = transfer && (step === 'approve' || step === 'deposit') && !transfer.deposit;
  function finish() {
    if (!transfer) return;
    void run('Updating…', async () => {
      await saveFunding(key, null, transfer);
      setStatus(undefined);
      setAmount('');
      if (!editable) close();
    });
  }
  if (!open) return pending ? <div className={'notice fund-summary ' + (done ? 'success' : 'info')} role="status">
    {done ? <CheckCircle2 size={18} /> : <Clock3 size={18} />}
    <span>{title}{summary && ' · ' + summary + ' USDC'}{checkError ? ' · ' + checkError : step && ' · ' + messages[step]}</span>
    <button className="button secondary small notice-link" disabled={disabled} onClick={show}>View deposit</button>
  </div> : null;

  const attempt = transfer?.deposit ?? transfer?.approval;
  return <Modal title="Fund account" onClose={disabled ? undefined : close}>
    <div className="form-stack funding">
      <div className="fund-route">
        <div><small>Arc Testnet</small><strong>USDC</strong></div>
        <ArrowRight size={20} />
        <div><small>Miden Testnet</small><strong>USDCx</strong></div>
      </div>
      {!status && !pending && <form className="form-stack" onSubmit={review}>
        <label>Amount (USDC)<input autoFocus inputMode="decimal" autoComplete="off" placeholder="0.00"
          value={amount} onChange={event => setAmount(event.target.value)} required disabled={disabled} /></label>
        <p>Circle xReserve creates a public note. Leave some USDC for Arc gas. You’ll review the Miden fee when you claim.</p>
        <button className="button primary" disabled={disabled}><ArrowDownToLine size={17} /> Review deposit</button>
      </form>}
      {!status && pending && !checkError && <p role="status">Checking your saved deposit…</p>}
      {transfer && status && <>
        <dl className="review-details">
          <div><dt>Deposit</dt><dd>{summary} USDC</dd></div>
          <div><dt>Public note</dt><dd>{summary} USDCx</dd></div>
          <div><dt>Circle fee limit</dt><dd>0 USDC</dd></div>
          <div><dt>{gas ? 'Maximum Arc gas' : 'Arc gas'}</dt><dd>{gas ? formatEther(gas.fee) + ' USDC' : 'Extra, in USDC'}</dd></div>
          <div className="long-detail"><dt>From Arc</dt><dd><code>{transfer.sender}</code></dd></div>
          <div className="long-detail"><dt>To Miden</dt><dd><code>{wallet.address}</code></dd></div>
          {editable && <div className="long-detail"><dt>Circle xReserve contract</dt><dd><code>{arcRoute.xReserve}</code></dd></div>}
          {'noteId' in status && <div className="long-detail"><dt>Note ID</dt><dd><code>{status.noteId}</code></dd></div>}
          {'block' in status && <div><dt>Note delivered</dt><dd>Block {status.block}</dd></div>}
          {'receipt' in status && status.receipt && <div><dt>Claim confirmed</dt><dd>
            <a href={explorerUrl + '/tx/' + status.receipt.txId} target="_blank" rel="noreferrer">Block {status.receipt.block} <ExternalLink size={14} /></a>
          </dd></div>}
        </dl>
        {(transfer.approval?.hash || transfer.deposit?.hash) && <div className="form-links">
          {transfer.approval?.hash && <ArcLink hash={transfer.approval.hash}>View approval</ArcLink>}
          {transfer.deposit?.hash && <ArcLink hash={transfer.deposit.hash}>View deposit</ArcLink>}
        </div>}
        <p role="status" className={done ? 'notice success' : 'notice info'}>{messages[status.step]}</p>
        {(step === 'approving' || step === 'depositing' || step === 'unverified') && attempt && !attempt.hash && <>
          <label>Original Arc transaction hash<input value={hash} placeholder="0x…" disabled={disabled}
            onChange={event => setHash(event.target.value.trim())} /></label>
          <button className="button secondary" disabled={disabled || !hash}
            onClick={() => void run('Checking transaction…', async signal => {
              setStatus(await trackFunding(wallet, transfer, signal, hash as Hex));
              setHash('');
            })}>Recover from hash</button>
        </>}
        {editable && step === 'deposit' && <p className="muted">Editing the amount leaves your existing Arc allowance in place.</p>}
        {gas && <div className="modal-actions">
          <button className="button secondary" onClick={() => gas.finish(false)}>Cancel</button>
          <button className="button primary" onClick={() => gas.finish(true)}>
            {step === 'approve' ? 'Sign approval' : 'Sign deposit'}</button>
        </div>}
        {editable && !gas && <div className="modal-actions">
          <button className="button secondary" disabled={disabled} onClick={finish}>Edit amount</button>
          <button className="button primary" disabled={disabled} onClick={() => submit(transfer, status.step === 'approve' ? 'approve' : 'deposit')}>
            {step === 'approve' ? 'Approve USDC' : 'Deposit USDC'}</button>
        </div>}
        {status.step === 'delivered' && <button className="button primary" disabled={disabled || !canClaim}
          onClick={() => claim(status.noteId, BigInt(transfer.amount))}>Review claim</button>}
        {(status.step === 'expired' || status.step === 'replaced') && <button className="button primary" disabled={disabled || !canClaim}
          onClick={() => void run('Checking the previous claim…', async signal => {
            await reopenClaim(wallet, transfer, status.noteId, signal);
            claim(status.noteId, BigInt(transfer.amount));
          })}>Review new claim</button>}
        {(done || step === 'reverted') && <button className="button primary" disabled={disabled} onClick={finish}>Done</button>}
      </>}
      {busy && !gas && <p role="status"><RefreshCw className="rotating" size={16} /> {busy}</p>}
      {(failure || error || checkError) && <ErrorMessage>{error || failure || checkError}</ErrorMessage>}
      {pending && !done && <button className="text-button" disabled={disabled} onClick={() => { setFailure(''); refresh(); }}>Check status</button>}
      <p className="muted">This browser saves your progress. Reconnect the same wallet and Miden account after a reload.</p>
    </div>
  </Modal>;
}
