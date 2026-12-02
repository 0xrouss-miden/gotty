import { useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import type { EvmWallet, MidenSession, OperationHandle, OperationStatus, PrivateNoteDisclosure, Receipt, Review, Snapshot, SwapFillDisclosure, SwapFillReview } from '@gotty/miden';
import { formatAmount, parseAmount } from '@gotty/miden/miden/amount';
import { GuardianSessionEndedError } from '@gotty/miden/miden/errors';
import { SwapConsent, SwapOfferForm, SwapReviewTerms } from './SwapFill';

type PanelReview = Review | SwapFillReview;
type Disclosure = PrivateNoteDisclosure | SwapFillDisclosure;
type ConfirmDisclosure = (disclosure: Disclosure, signal: AbortSignal) => Promise<boolean>;

type Binding = {
  lifetime: AbortController;
  session?: MidenSession;
  busy: boolean;
  payment?: { handle: OperationHandle; receipt?: Receipt };
  swapProposalId?: string;
};
type View = {
  session?: MidenSession;
  snapshot?: Snapshot;
  review?: PanelReview;
  consent?: { disclosure: Disclosure; decide(accept: boolean): void };
  picker?: { ids: readonly string[]; choose(id: string): void };
  stage?: string;
  error?: string;
  checkStatus?: boolean;
  leaving?: boolean;
  restoredSwap?: 'saved' | OperationStatus['status'];
  swapSaveFailed?: boolean;
};
type Props = {
  address: string;
  source: object | string;
  getWallet(lifetime: AbortController): Promise<EvmWallet>;
  disconnect(): Promise<void>;
  disconnectLabel: string;
};

const swapCheckpointKey = (wallet: string, accountId: string) => `gotty.example.swap-fill.v1.${wallet.toLowerCase()}.${accountId}`;

function restoreSwap(wallet: string, accountId: string): OperationHandle | undefined {
  try {
    const saved: OperationHandle | null = JSON.parse(sessionStorage.getItem(swapCheckpointKey(wallet, accountId)) ?? 'null');
    // getOperationStatus validates the full handle against the connected account and Guardian.
    if (saved?.version === 1 && saved.network === 'testnet' && saved.accountId === accountId && typeof saved.proposalId === 'string') return saved;
  } catch { /* An empty or unavailable tab store has no previous fill to look up. */ }
}

const restoredSwapText = {
  saved: 'Check status to find your last swap fill from this tab.',
  pending: 'Your last swap fill is pending.',
  unknown: 'The result of your last swap fill is still unknown.',
  replaced: 'Your last swap fill was replaced.',
  expired: 'Your last swap fill expired.',
};

const units = (amount: bigint) => `${formatAmount(amount)} USDCx`;
const message = (error: unknown) => error instanceof Error ? error.message : 'The wallet request failed.';

function RecentActivity({ snapshot, tokenId }: { snapshot: Snapshot; tokenId: string }) {
  const rows = snapshot.history.flatMap(({ inputNotes, outputNotes, timestamp, decodeWarnings }) => [
    ...inputNotes.map(note => ({ note, action: 'Claimed' })),
    // A swap fill also emits a P2ID. An ordinary outgoing payment has no input note.
    ...(inputNotes.length === 0 && !decodeWarnings?.some(w => w.section === 'input_notes' || w.section === 'tx_summary')
      ? outputNotes.map(note => ({ note, action: 'Sent' })) : []),
  ].flatMap(({ note, action }) => {
    if (note.tag !== 'p2id' && note.tag !== 'p2ide') return [];
    const asset = note.assets.find(item => item.assetId === tokenId);
    return asset?.amount ? [{ noteId: note.noteId, action, amount: BigInt(asset.amount), timestamp }] : [];
  }));
  return <details><summary>Recent confirmed payments</summary>
    {rows.length ? <ul>{rows.map(row => <li key={`${row.action}:${row.noteId}`}>
      {row.action} {units(row.amount)} · <time dateTime={row.timestamp}>{new Date(row.timestamp).toLocaleString()}</time><br />
      <code>{row.noteId}</code>
    </li>)}</ul> : <p>No recent payments.</p>}
  </details>;
}

export function WalletPanel({ address, source, getWallet, disconnect, disconnectLabel }: Props) {
  const binding = useRef<Binding | null>(null);
  const retainedHost = useRef<AbortController>(undefined);
  const chosenId = useRef<string>(undefined);
  const [view, setView] = useState<View>({});

  function releaseRetainedHost() {
    const host = retainedHost.current;
    retainedHost.current = undefined;
    host?.abort();
  }
  function release(keepRetainedHost = false) {
    const previous = binding.current;
    binding.current = null;
    if (!keepRetainedHost) releaseRetainedHost();
    previous?.lifetime.abort();
    void previous?.session?.close().catch(console.error);
  }
  useLayoutEffect(() => {
    chosenId.current = undefined;
    setView({});
    return release;
  }, [address, source]);

  function update(current: Binding, change: Partial<View>) {
    if (binding.current === current) setView(previous => binding.current === current ? { ...previous, ...change } : previous);
  }

  async function connect() {
    if (binding.current) return;
    const current: Binding = { lifetime: new AbortController(), busy: true };
    const { signal } = current.lifetime;
    binding.current = current;
    function hostLost() {
      if (binding.current !== current && retainedHost.current !== current.lifetime) return;
      chosenId.current = undefined;
      release();
      setView({ error: 'The connected wallet changed or disconnected.' });
    }
    signal.addEventListener('abort', hostLost, { once: true });
    setView(previous => ({ ...previous, error: undefined, stage: 'Connecting to Miden…' }));
    try {
      const [{ connectMiden }, wallet] = await Promise.all([import('@gotty/miden'), getWallet(current.lifetime)]);
      signal.throwIfAborted();
      const session = await connectMiden({
        wallet, signal, accountId: chosenId.current,
        onOperationUpdate(handle, operationSignal) {
          operationSignal.throwIfAborted();
          current.payment = { handle };
          if (handle.proposalId === current.swapProposalId) {
            try { sessionStorage.setItem(swapCheckpointKey(address, handle.accountId), JSON.stringify(handle)); }
            catch { update(current, { swapSaveFailed: true }); }
          }
        },
        selectAccount: (ids, selectionSignal) => new Promise<string>((resolve, reject) => {
          selectionSignal.throwIfAborted();
          const cancel = () => reject(selectionSignal.reason);
          selectionSignal.addEventListener('abort', cancel, { once: true });
          update(current, { picker: { ids, choose(id) {
            selectionSignal.removeEventListener('abort', cancel);
            update(current, { picker: undefined });
            resolve(id);
          } } });
        }),
      });
      if (binding.current !== current) { await session.close(); return; }
      releaseRetainedHost();
      current.session = session;
      chosenId.current = session.id;
      function ended() {
        if (binding.current !== current) return;
        const reason: unknown = session.signal.reason;
        if (!(reason instanceof GuardianSessionEndedError)) { hostLost(); return; }
        binding.current = null;
        current.session = undefined;
        // Keep listening to the host while its last successful balance is on screen.
        // The Miden session and its signing authority end immediately.
        retainedHost.current = current.lifetime;
        void session.close().catch(console.error);
        setView(previous => ({ snapshot: previous.snapshot, error: reason.message }));
      }
      if (session.signal.aborted) { ended(); return; }
      session.signal.addEventListener('abort', ended, { once: true });
      const saved = restoreSwap(address, session.id);
      if (saved) {
        current.payment = { handle: saved };
        current.swapProposalId = saved.proposalId;
      }
      update(current, { session, snapshot: undefined, restoredSwap: saved ? 'saved' : undefined, stage: 'Reading your account…' });
      const snapshot = await session.refresh();
      update(current, { snapshot: saved ? { ...snapshot, receipt: undefined } : snapshot });
    } catch (error) {
      if (binding.current !== current) return;
      if (!current.session) {
        if (error instanceof DOMException && error.name === 'AbortError') { hostLost(); return; }
        release(true);
        setView(previous => ({ snapshot: previous.snapshot, error: message(error) }));
      } else {
        update(current, { error: message(error) });
      }
    } finally {
      current.busy = false;
      update(current, { stage: undefined });
    }
  }

  async function run(stage: string, action: (session: MidenSession, current: Binding) => Promise<void>) {
    const current = binding.current;
    if (!current?.session || current.busy) return;
    current.busy = true;
    update(current, { stage, error: undefined });
    try { await action(current.session, current); }
    catch (error) { update(current, { error: message(error) }); }
    finally { current.busy = false; update(current, { stage: undefined }); }
  }
  function refresh() {
    void run('Checking Miden…', async (session, current) => {
      const snapshot = await session.refresh();
      const showSnapshot = (receipt = snapshot.receipt) => update(current, {
        snapshot: { ...snapshot, receipt }, checkStatus: false,
      });
      const payment = current.payment;
      if (payment && current.swapProposalId === payment.handle.proposalId) {
        const { handle } = payment;
        const known = snapshot.receipt?.proposalId === handle.proposalId ? snapshot.receipt : undefined;
        if (known?.txId && known.txId === handle.txId && known.block !== undefined) {
          update(current, { snapshot, checkStatus: false, restoredSwap: 'confirmed' });
          return;
        }
        // An account refresh may describe a different payment, including one made on another device.
        update(current, { snapshot: { ...snapshot, receipt: known && { proposalId: handle.proposalId } }, checkStatus: false });
        const status = await session.getOperationStatus(handle);
        let receipt: Receipt | undefined;
        if (status.status === 'confirmed') {
          if (status.receipt.proposalId !== handle.proposalId) throw new Error('The saved swap receipt has a different proposal ID.');
          const included = handle.txId && status.receipt.txId === handle.txId && status.receipt.block !== undefined;
          receipt = included ? status.receipt : { proposalId: handle.proposalId };
        }
        update(current, { snapshot: { ...snapshot, receipt }, checkStatus: false, restoredSwap: status.status });
        return;
      }
      if (!payment?.handle.txId || snapshot.receipt?.proposalId !== payment.handle.proposalId || snapshot.receipt.block !== undefined) {
        showSnapshot();
        return;
      }
      showSnapshot(payment.receipt);
      if (payment.receipt) return;

      const status = await session.getOperationStatus(payment.handle);
      if (current.payment === payment && status.status === 'confirmed' && status.receipt.block !== undefined &&
          status.receipt.proposalId === payment.handle.proposalId && status.receipt.txId === payment.handle.txId) {
        payment.receipt = status.receipt;
        showSnapshot(status.receipt);
      }
    });
  }
  function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    void run('Preparing transfer…', async (session, current) => {
      const review = await session.prepareSend({ to: String(data.get('recipient')), amount: parseAmount(String(data.get('amount'))) });
      update(current, { review });
    });
  }
  async function preparePrivateReview(current: Binding, prepare: (confirm: ConfirmDisclosure) => Promise<PanelReview>) {
    let declined = false;
    try {
      const review = await prepare((disclosure, signal) => {
        signal.throwIfAborted();
        return new Promise<boolean>((resolve, reject) => {
          let settled = false;
          const aborted = () => {
            settled = true;
            update(current, { consent: undefined });
            reject(signal.reason);
          };
          signal.addEventListener('abort', aborted, { once: true });
          update(current, { consent: { disclosure, decide(accept) {
            if (settled || signal.aborted || binding.current !== current) return;
            settled = true;
            signal.removeEventListener('abort', aborted);
            declined = !accept;
            update(current, { consent: undefined });
            resolve(accept);
          } } });
        });
      });
      update(current, { review });
    } catch (error) {
      if (!declined) throw error;
    }
  }
  function claim(noteId: string) {
    void run('Preparing claim…', (session, current) => preparePrivateReview(current,
      confirmDisclosure => session.prepareClaim(noteId, { confirmDisclosure })));
  }
  function prepareSwap(noteId: string, file: File) {
    void run('Reading private swap offer…', async (session, current) => {
      const noteBytes = new Uint8Array(await file.arrayBuffer());
      current.lifetime.signal.throwIfAborted();
      session.signal.throwIfAborted();
      await preparePrivateReview(current, confirmDisclosure => session.prepareSwapFill({ noteId, noteBytes, confirmDisclosure }));
    });
  }
  function authorize(review: PanelReview) {
    void run('Authorizing and submitting…', async (session, current) => {
      current.swapProposalId = review.kind === 'swap-fill' ? review.id : undefined;
      update(current, { checkStatus: true, restoredSwap: undefined, swapSaveFailed: false });
      try { await session.authorize(review.id, current.lifetime.signal); }
      finally { session.cancelReview(review.id); update(current, { review: undefined }); }
    });
  }

  async function leaveHost() {
    release();
    chosenId.current = undefined;
    const current: Binding = { lifetime: new AbortController(), busy: true };
    binding.current = current;
    setView({ leaving: true, stage: 'Disconnecting wallet…' });
    let error: string | undefined;
    try { await disconnect(); }
    catch (failure) { error = message(failure); }
    if (binding.current === current) { release(); setView({ error }); }
  }

  const { session, snapshot, review, stage, consent } = view;
  const busy = Boolean(stage);
  const canPrepare = Boolean(session && snapshot && !snapshot.pending && !busy && !review && !view.checkStatus);
  return <>
    <section>
      <h2>Connected Ethereum wallet</h2>
      <p><code>{address}</code></p>
      <div className="actions">
        {!session && !busy && <button onClick={() => void connect()}>{chosenId.current ? 'Reconnect to Miden' : 'Connect to Miden'}</button>}
        {!session && busy && !view.leaving && <button className="secondary" onClick={() => {
          chosenId.current = undefined;
          release();
          setView({});
        }}>Cancel connection</button>}
        <button className="secondary" disabled={view.leaving} onClick={() => void leaveHost()}>{disconnectLabel}</button>
      </div>
    </section>
    {stage && <p role="status">{stage}</p>}
    {view.error && <p role="alert">{view.error}</p>}
    {consent && session && (consent.disclosure.action === 'swap-fill'
      ? <SwapConsent disclosure={consent.disclosure} tokenId={session.tokenId} decide={consent.decide} />
      : <section aria-labelledby="private-claim-title">
      <h2 id="private-claim-title">Prepare a private claim</h2>
      <p>Claim {units(consent.disclosure.amount)} from note <code>{consent.disclosure.noteId}</code>.</p>
      <dl>
        <dt>Guardian</dt><dd><code>{consent.disclosure.guardian.url}</code> receives {consent.disclosure.guardian.receives === 'full-input-note' ? 'the full input note' : 'payment details and note salt'}.</dd>
        <dt>Remote prover</dt><dd><code>{consent.disclosure.prover.url}</code> receives the transaction witness.</dd>
        <dt>Miden RPC</dt><dd><code>{consent.disclosure.rpc.url}</code> receives sync queries containing tracked account IDs, note tags and nullifier prefixes. It can look up {consent.disclosure.rpc.noteLookup === 'input-note-id-if-needed' ? 'the input note ID if needed' : 'the output note ID'} and receives the proven transaction on submission.</dd>
        <dt>Validators</dt><dd>The validator set can decrypt the transaction inputs submitted through Miden RPC.</dd>
      </dl>
      <div className="actions"><button className="secondary" onClick={() => consent.decide(false)}>Cancel claim</button>
        <button onClick={() => consent.decide(true)}>Share note and review</button></div>
    </section>)}
    {view.picker && <section><h2>Choose a Miden account</h2>
      {view.picker.ids.map(id => <p key={id}><button className="secondary" onClick={() => view.picker?.choose(id)}><code>{id}</code></button></p>)}
    </section>}
    {!session && snapshot && <p>Your last known balance was {units(snapshot.balance)}. Reconnect to update it.</p>}
    {session && <>
      <section>
        <h2>Your Miden account</h2>
        <p><code>{session.address}</code></p>
        <p>{snapshot ? units(snapshot.balance) : 'Balance unavailable'}</p>
        <div className="actions"><button className="secondary" disabled={busy || Boolean(review)} onClick={refresh}>Check status</button>
          <a href="https://faucet.testnet.miden.io" target="_blank" rel="noreferrer">Testnet faucet</a></div>
        {view.swapSaveFailed && <p role="status">This tab could not save your swap for lookup after a reload.</p>}
        {view.restoredSwap && view.restoredSwap !== 'confirmed' && <p role="status">{restoredSwapText[view.restoredSwap]}</p>}
        {view.checkStatus ? <p role="status">Check the transaction status before making another payment.</p>
          : snapshot?.retryProof ? <p>Proof pending. <button disabled={busy} onClick={() => void run('Retrying proof…', async (s, current) => {
            update(current, { checkStatus: true });
            await s.retryProof(current.lifetime.signal);
          })}>Retry proof</button></p>
          : snapshot?.pending ? <p role="status">Account update pending.</p>
          : snapshot?.expired ? <p role="status">Transaction expired.</p>
          : snapshot?.receipt && <p role="status">Confirmed{snapshot.receipt.block === undefined ? ' by Guardian' : ` in block ${snapshot.receipt.block}`}.
            {snapshot.receipt.txId && <> <a href={`https://testnet.midenscan.com/tx/${snapshot.receipt.txId}`} target="_blank" rel="noreferrer">View transaction</a></>}</p>}
        {snapshot?.recoveryIncomplete && <p>Note recovery is incomplete. Check status again.</p>}
        {snapshot && <RecentActivity snapshot={snapshot} tokenId={session.tokenId} />}
      </section>
      {review ? <section aria-labelledby="operation-review-title">
        {review.kind === 'swap-fill' ? <SwapReviewTerms review={review} tokenId={session.tokenId} /> : <>
          <h2 id="operation-review-title">{review.kind === 'send' ? 'Review public transfer' : 'Review note claim'}</h2>
          <dl><dt>Amount</dt><dd>{units(review.amount)}</dd><dt>Recipient</dt><dd><code>{review.kind === 'send' ? review.recipient : session.address}</code></dd>
          {review.kind === 'claim' && <><dt>Note ID</dt><dd><code>{review.noteId}</code></dd></>}
          <dt>Fee</dt><dd>{units(review.fee)}</dd></dl></>}
        <div className="actions"><button disabled={busy} onClick={() => authorize(review)}>Authorize with wallet</button>
          <button className="secondary" disabled={busy} onClick={() => { session.cancelReview(review.id); setView(v => ({ ...v, review: undefined })); }}>Cancel</button></div>
      </section> : <>
        <section><h2>Send USDCx</h2><form onSubmit={send}>
          <label>Recipient Miden address<input name="recipient" placeholder="mtst1…" autoComplete="off" disabled={!canPrepare} required /></label>
          <label>Amount in USDCx<input name="amount" inputMode="decimal" placeholder="1.00" disabled={!canPrepare} required /></label>
          <button disabled={!canPrepare}>Review transfer</button>
        </form></section>
        <SwapOfferForm disabled={!canPrepare} prepare={prepareSwap} />
        <section><h2>Notes to claim</h2>
          {Boolean(snapshot?.notes.length) && <p>Preparing a claim shares that note with Guardian.</p>}
          {snapshot?.notes.length ? <ul>{snapshot.notes.map(note => <li key={note.id}>{note.visibility === 'private' ? 'Private note · ' : ''}{units(note.amount)} from <code>{note.sender}</code>{' '}
            <button disabled={!canPrepare} onClick={() => claim(note.id)}>Review claim</button>
          </li>)}</ul> : <p>{snapshot ? 'No claimable notes.' : 'Check status to load notes.'}</p>}
        </section>
      </>}
    </>}
  </>;
}
