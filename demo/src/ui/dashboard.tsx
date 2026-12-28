import { PendingUpdate, signingClosed } from '../../../examples/shared/ApprovalWindow.tsx';
import { recoveryStatus } from '../../../examples/shared/recoveryStatus.ts';
import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { ArrowDownLeft, ArrowUpRight, Check, ChevronDown, CircleCheck, Clock3, Copy, ExternalLink, Inbox, Plus, RefreshCw, WalletCards } from 'lucide-react';
import { explorerUrl, faucetUrl } from '../config.ts';
import type { AccountSnapshot, HistoryPage, MidenSession, OperationHandle, ProvingMode, Review } from '@gotty/miden';
import { amountText, displayAmount, isUsdcx } from '../assets.ts';
import { deliveredAt, ImportNoteForm, isClaimed, useClaimChecks, type ReceivedNoteFile } from './private-note.tsx';
import { ErrorMessage, Modal } from './shared.tsx';

const shorten = (value: string) => `${value.slice(0, 10)}…${value.slice(-7)}`;

function Time({ value }: { value: string }) {
  return <time dateTime={value}>{new Date(value).toLocaleString('en-US', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })}</time>;
}

function CopyButton({ value, label = 'Copy' }: { value: string; label?: string }) {
  const [result, setResult] = useState<'copied' | 'failed'>();
  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setResult('copied');
    } catch { setResult('failed'); }
  }
  return <button className="button secondary" onClick={() => void copy()}>{result === 'copied' ? <Check size={16} /> : <Copy size={16} />} {result === 'copied' ? 'Copied' : result === 'failed' ? 'Copy failed' : label}</button>;
}

type DashboardProps = {
  wallet: MidenSession<ProvingMode>;
  evmAddress: string;
  snapshot?: AccountSnapshot;
  pendingOperations: readonly OperationHandle[];
  busy: boolean;
  paused: boolean;
  status?: string;
  error?: string;
  noteNotice?: string;
  refresh: () => void;
  retryProof: () => void;
  retrySubmission: (txId: string) => void;
  send: (faucetId: string) => void;
  receive: () => void;
  fund?: () => void;
  renderFunding?: (entries: AccountSnapshot['history']) => ReactNode;
  claim: (id: string, faucetId: string) => void;
  downloadNote: (nonce: number, noteId: string) => void;
  deliverNote: (nonce: number, noteId: string, recipientId?: string) => void;
  loadActivity: (cursor: string | undefined, show: (page: HistoryPage) => void) => void;
};

export function Dashboard({ wallet, evmAddress, snapshot, pendingOperations, busy, paused, status, error, noteNotice, refresh, retryProof, retrySubmission, send, receive, fund, renderFunding, claim, downloadNote, deliverNote, loadActivity }: DashboardProps) {
  const [selectedId, setSelectedId] = useState(wallet.tokenId);
  const [activity, setActivity] = useState<{
    wallet: typeof wallet; evmAddress: string; recent: AccountSnapshot['history']; loaded?: HistoryPage;
  }>();
  const notes = snapshot?.fungibleNotes ?? snapshot?.notes.map(note => ({ ...note, faucetId: wallet.tokenId })) ?? [];
  const balances = new Map([[wallet.tokenId, snapshot?.balance ?? 0n]]);
  for (const asset of snapshot?.account.assets ?? []) {
    if (asset.kind === 'fungible') balances.set(asset.issuerId, asset.amount);
  }
  for (const note of notes) {
    if (!balances.has(note.faucetId)) balances.set(note.faucetId, 0n);
  }
  if (!balances.has(selectedId)) balances.set(selectedId, 0n);
  const selectedBalance = balances.get(selectedId) ?? 0n;
  const balance = displayAmount(selectedBalance, selectedId);
  // Keep the last successful read for display only, including older pages from this session.
  const cached = activity?.wallet === wallet && activity.evmAddress === evmAddress && !wallet.signal.aborted ? activity : undefined;
  const recent = (snapshot?.historyUnavailable ? cached?.recent : snapshot?.history) ?? [];
  const oldest = recent.at(-1)?.nonce ?? 1;
  const loaded = cached?.loaded;
  const earlier = recent.length && loaded && loaded.entries[0]?.nonce >= oldest - 1 ? loaded : undefined;
  useEffect(() => {
    if (!snapshot || wallet.signal.aborted) setActivity(undefined);
    else if (!snapshot.historyUnavailable) setActivity({ wallet, evmAddress, recent: snapshot.history, loaded: earlier });
    else if (!cached) setActivity(undefined);
  }, [wallet, evmAddress, snapshot?.history, snapshot?.historyUnavailable]);
  function showEarlier(page: HistoryPage) {
    const loaded = { ...page, entries: [...(earlier?.entries ?? []), ...page.entries] };
    setActivity(current => current?.wallet === wallet && current.evmAddress === evmAddress ? { ...current, loaded } : current);
  }
  const entries = [...recent, ...(earlier?.entries.filter(entry => entry.nonce < oldest) ?? [])];
  const history = entries.flatMap(entry => {
    const received = entry.inputNotes.filter(note => note.tag === 'p2id' || note.tag === 'p2ide');
    const sent = entry.outputNotes.filter(note => note.tag === 'p2id' || note.tag === 'p2ide');
    return [...received.map(note => ({ note, incoming: true })), ...sent.map(note => ({ note, incoming: false }))]
      .flatMap(({ note, incoming }) => note.assets.flatMap(asset =>
        asset.kind === 'fungible' && asset.amount !== undefined
          ? [{ id: note.noteId, faucetId: asset.assetId, incoming, amount: BigInt(asset.amount), timestamp: entry.timestamp, nonce: entry.nonce,
            to: incoming ? undefined : note.recipient, delivered: deliveredAt(note.noteId), claimed: isClaimed(note.noteId),
            isPrivate: !incoming && note.tag === 'p2id' && note.noteType === 'private' && note.assets.length === 1 }] : []));
  });
  useClaimChecks(wallet, history.filter(entry => entry.isPrivate).map(({ nonce, id }) => ({ nonce, noteId: id })), paused);
  const writeDisabled = busy || !snapshot || snapshot.pending;
  const resubmission = snapshot?.retrySubmission;
  const receipt = snapshot?.receipt;

  return <main className="dashboard">
    <div className="page-heading">
      <div><h1>Miden Wallet</h1><p className="muted">{wallet.recovered ? 'Account recovered' : 'Account connected'}</p></div>
      <button className="button secondary" onClick={refresh} disabled={busy}><RefreshCw size={16} className={busy ? 'rotating' : ''} /> Refresh</button>
    </div>
    {error && <ErrorMessage>{error}</ErrorMessage>}
    {noteNotice && <p className="notice info" role="status">{noteNotice}</p>}
    {status && <div className="notice info" role="status"><RefreshCw size={17} className="rotating" />{status}</div>}
    {snapshot?.recoveryIncomplete && <div className="notice info" role="status">{recoveryStatus(snapshot.recoveryError, 'Refresh')}</div>}
    {snapshot?.expired && !snapshot.pending && <div className="notice info" role="status"><Clock3 size={18} /> The transaction expired. Refresh its status before trying again.</div>}
    {resubmission ? <div className="notice info" role="status"><Clock3 size={18} />
      <span>Delivery unconfirmed for <code>{resubmission.txId}</code>. Expires at block {resubmission.txExpiresAt}.</span>
      <button className="button secondary small notice-link" onClick={() => retrySubmission(resubmission.txId)} disabled={busy}>Resend this transaction</button>
    </div> : snapshot?.retryProof ? <div className="notice info" role="status"><Clock3 size={18} /> Proof pending.
      <button className="button secondary small notice-link" onClick={retryProof} disabled={busy}>Retry proof</button>
    </div> : snapshot?.pending && <div className="notice info" role="status"><Clock3 size={18} />
      <PendingUpdate snapshot={snapshot} operations={pendingOperations} journal />
    </div>}
    {receipt && (receipt.txId && receipt.block !== undefined ? <div className="notice success" role="status"><CircleCheck size={18} />
      <span>Transaction confirmed on Miden · Block {receipt.block}.</span>
      <a className="notice-link" href={`${explorerUrl}/tx/${receipt.txId}`} target="_blank" rel="noreferrer">View transaction <ExternalLink size={14} /></a>
    </div> : <div className="notice info" role="status"><Clock3 size={18} />Guardian confirmed the proposal. Inclusion is unverified.</div>)}

    <div className="wallet-grid">
      <section className="balance-card" aria-label="Available balance">
        <div className="balance-heading"><div className="balance-label"><WalletCards size={19} /> Available balance</div>
          {balances.size > 1 && <select aria-label="Balance asset" value={selectedId} onChange={event => setSelectedId(event.target.value)}>
            {Array.from(balances.keys(), id => <option key={id} value={id}>{isUsdcx(id) ? 'USDCx' : id}</option>)}
          </select>}
        </div>
        <div className="balance-value">{snapshot ? balance.value : '—'} <span>{balance.unit}</span></div>
        {!isUsdcx(selectedId) && <div className="balance-issuer">Token issuer <code>{selectedId}</code></div>}
        <div className="balance-actions">
          {fund && isUsdcx(wallet.tokenId) && <button className="button on-dark" onClick={fund} disabled={busy}><Plus size={19} /> Fund account</button>}
          <button className="button on-dark" onClick={receive}><ArrowDownLeft size={19} /> Receive</button>
          <button className="button primary" onClick={() => send(selectedId)} disabled={writeDisabled || selectedBalance === 0n}><ArrowUpRight size={19} /> Send</button>
        </div>
      </section>
      <section className="panel account-card">
        <h2>Your account</h2>
        <div className="address-group"><span>Miden address</span><code>{wallet.address}</code></div>
        <div className="address-group"><span>EVM wallet</span><code>{evmAddress}</code></div>
        <CopyButton value={wallet.address} label="Copy Miden address" />
      </section>
    </div>

    {renderFunding?.(entries)}
    <div className="wallet-grid wallet-lists">
      <section className="panel">
        <h2>Notes to claim {Boolean(notes.length) && <span className="count">{notes.length}</span>}</h2>
        {notes.length ? <ul className="list-plain">{notes.map(note => <li className="activity-row" key={note.id}>
          <span className="activity-icon"><ArrowDownLeft size={19} /></span>
          <div className="activity-text"><strong>{amountText(note.amount, note.faucetId)}</strong>
            {!isUsdcx(note.faucetId) && <small>Issuer <code>{note.faucetId}</code></small>}
            <small>From <code title={note.sender}>{shorten(note.sender)}</code>{note.visibility === 'private' ? ' · Private' : ''}</small>
          </div>
          <button className="button secondary small" disabled={writeDisabled} onClick={() => claim(note.id, note.faucetId)}>Claim</button>
        </li>)}</ul> : <div className="empty"><Inbox size={21} />{snapshot?.recoveryError ? 'Some notes may still be missing.'
          : snapshot && !snapshot.recoveryIncomplete ? 'No pending notes.' : 'Checking for notes…'}</div>}
      </section>
      <section className="panel">
        <h2>Confirmed activity</h2>
        {snapshot?.historyUnavailable && <p role="status">Payment history is temporarily unavailable. {history.length > 0 &&
          'Activity from the last successful refresh may be out of date. '}Select Refresh to retry.</p>}
        {history.length ? <ul className="list-plain">{history.map(entry => <li key={`${entry.id}-${entry.incoming}-${entry.faucetId}`}>
          <details className="activity-details">
            <summary className="activity-row">
              <span className="activity-icon">{entry.incoming ? <ArrowDownLeft size={19} /> : <ArrowUpRight size={19} />}</span>
              <span className="activity-text"><strong>{entry.incoming ? 'Note claimed' : 'Sent'}</strong>
                {entry.to && <small>To <code title={entry.to}>{shorten(entry.to)}</code></small>}
                {!isUsdcx(entry.faucetId) && <small>Issuer <code>{entry.faucetId}</code></small>}
                <Time value={entry.timestamp} />
              </span>
              <span className="activity-amount">
                <strong>{entry.incoming ? '+' : '−'}{amountText(entry.amount, entry.faucetId)}</strong>
                <small>Note ID <ChevronDown size={14} /></small>
              </span>
            </summary>
            <code>{entry.id}</code>
          </details>
          {entry.isPrivate && <div className="note-actions">
            {entry.claimed ? <small>Claimed by the recipient</small> : <>
              {entry.delivered && <small>Delivered to Note Transport · <Time value={entry.delivered} /></small>}
              <button className="button secondary small" disabled={busy} onClick={() => deliverNote(entry.nonce, entry.id, entry.to)}>{entry.delivered ? 'Deliver again' : 'Deliver note'}</button>
            </>}
            <button className="button secondary small" disabled={busy} onClick={() => downloadNote(entry.nonce, entry.id)}>Download note file</button>
          </div>}
        </li>)}</ul> : !snapshot?.historyUnavailable && <div className="empty"><Clock3 size={21} />{snapshot ? 'No transactions yet.' : 'Loading activity…'}</div>}
        {!snapshot?.historyUnavailable && (earlier ? earlier.nextCursor : oldest > 1) && <button className="button secondary small" disabled={busy}
          onClick={() => loadActivity(earlier?.nextCursor, showEarlier)}>Show earlier activity</button>}
      </section>
    </div>
  </main>;
}

export function ReceiveDialog({ address, nativeFaucetId, close, refresh, importFile, busy, error }: {
  address: string; nativeFaucetId: string; close: () => void; refresh: () => void;
  importFile: (file: ReceivedNoteFile, expectedIssuer: string) => void; busy: boolean; error?: string;
}) {
  return <Modal title="Receive a payment" onClose={busy ? undefined : close}>
    <div className="address-group address-box"><span>Your testnet address</span><code>{address}</code></div>
    <div className="modal-actions"><CopyButton value={address} />
      <a className="button primary" href={faucetUrl} target="_blank" rel="noreferrer">Open testnet faucet <ExternalLink size={16} /></a>
    </div>
    <p className="muted">Share this address with the sender. The testnet faucet sends the asset used to pay fees.</p>
    <button className="text-button" disabled={busy} onClick={() => { close(); refresh(); }}>Check for new notes</button>
    <ImportNoteForm nativeFaucetId={nativeFaucetId} importFile={importFile} busy={busy} error={error} />
  </Modal>;
}

export function SendDialog({ faucetId, close, prepare, busy, error }: {
  faucetId: string; close: () => void; prepare: (address: string, amount: string, visibility: 'public' | 'private') => void; busy: boolean; error?: string;
}) {
  const [address, setAddress] = useState('');
  const [amount, setAmount] = useState('');
  const [visibility, setVisibility] = useState<'public' | 'private'>('public');
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    prepare(address, amount, visibility);
  }
  const usdcx = isUsdcx(faucetId);
  return <Modal title={usdcx ? 'Send USDCx' : 'Send token'} onClose={busy ? undefined : close}>
    <form className="form-stack" onSubmit={submit}>
      {!usdcx && <div className="address-group address-box"><span>Token issuer</span><code>{faucetId}</code></div>}
      <label>Note visibility<select value={visibility} disabled={busy} onChange={event => setVisibility(event.target.value === 'private' ? 'private' : 'public')}>
        <option value="public">Public note</option><option value="private">Private note</option>
      </select></label>
      <label>Recipient address<input autoFocus placeholder="mtst1…" autoComplete="off" value={address} onChange={e => setAddress(e.target.value)} required disabled={busy} /></label>
      <label>{usdcx ? 'Amount (USDCx)' : 'Amount in whole base units'}
        <input inputMode={usdcx ? 'decimal' : 'numeric'} placeholder={usdcx ? '0.00' : '100'} autoComplete="off"
          value={amount} onChange={e => setAmount(e.target.value)} required disabled={busy} />
      </label>
      {error && <ErrorMessage>{error}</ErrorMessage>}
      <button className="button primary" disabled={busy}>{busy ? 'Preparing…' : 'Review transfer'}</button>
    </form>
  </Modal>;
}

export function ReviewDialog({ review, accountAddress, observedBlock, proving, deliver, resumeApproval, stage, authorize, cancel, error }: {
  observedBlock?: number; proving: ProvingMode; deliver: boolean;
  review: Review; accountAddress: string; resumeApproval: boolean; stage?: string; error?: string; authorize: () => void; cancel?: () => void;
}) {
  const send = review.kind === 'send';
  const deadline = review.expiresAt;
  const stale = !stage && signingClosed(deadline, observedBlock);
  return <Modal title={send ? 'Review transfer' : 'Claim note'} onClose={cancel}>
    <dl className="review-details">
      <div><dt>Amount</dt><dd>{amountText(review.amount, review.faucetId)}</dd></div>
      <div className="long-detail"><dt>Token issuer</dt><dd><code>{review.faucetId}</code></dd></div>
      <div className="long-detail"><dt>Recipient</dt><dd><code>{send ? review.recipient : accountAddress}</code></dd></div>
      {!send && <div className="long-detail"><dt>Note ID</dt><dd><code>{review.noteId}</code></dd></div>}
      {resumeApproval && <div className="long-detail"><dt>Signed proposal ID</dt><dd><code>{review.id}</code></dd></div>}
      <div><dt>Proving</dt><dd>{proving === 'local' ? 'This browser' : 'Remote prover'}</dd></div>
      {deadline !== undefined && <div><dt>Approval deadline</dt><dd>Block {deadline}</dd></div>}
      <div><dt>Network fee</dt><dd>{amountText(review.fee, review.feeFaucetId)}</dd></div>
      {!isUsdcx(review.feeFaucetId) && review.feeFaucetId !== review.faucetId &&
        <div className="long-detail"><dt>Fee asset issuer</dt><dd><code>{review.feeFaucetId}</code></dd></div>}
      {review.feeFaucetId === review.faucetId && <div><dt>{send ? 'Total debit' : 'Net balance change'}</dt>
        <dd>{amountText(send ? review.amount + review.fee : review.amount - review.fee, review.faucetId)}</dd></div>}
    </dl>
    {stale && <p role="alert">This approval window has closed. {resumeApproval
      ? 'Your wallet already signed. Check saved operations before doing anything else.'
      : 'Cancel and open a fresh review.'}</p>}
    {resumeApproval && !stale && <p role="status">Your wallet signed this proposal. Guardian has not confirmed that it received the approval. Resume to continue with the same signature.</p>}
    {send && !resumeApproval && <p className="muted">{review.visibility === 'public' ? 'This transfer creates a public note for the recipient.'
      : deliver ? 'Once the payment confirms, Gotty delivers this private note through Note Transport. Keep this page open until the note is delivered.'
      : 'Your recipient needs a file to claim this private note. Once the payment is confirmed, download it from Confirmed activity.'}</p>}
    {error && <ErrorMessage>{error}</ErrorMessage>}
    <div className="modal-actions">
      {cancel && <button className="button secondary" onClick={cancel}>{resumeApproval && stale ? 'Close' : 'Cancel'}</button>}
      <button className="button primary" onClick={authorize} disabled={Boolean(stage) || stale}>{stage ?? (resumeApproval ? 'Resume signed approval' : 'Authorize with wallet')}</button>
    </div>
  </Modal>;
}
