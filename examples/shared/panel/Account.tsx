import { lazy, Suspense } from 'react';
import type { MidenSession, NonFungibleAsset, ProvingMode, Receipt, Snapshot } from '@gotty/miden';
import { PendingUpdate } from '../ApprovalWindow';
import { recoveryStatus } from '../recoveryStatus';
import { resumesApproval, units, type View } from './state';

// The display codec uses Miden words. Load it after the user opens a Miden session.
const NonFungibleInventory = lazy(() => import('../NonFungibleInventory'));

const restoredSwapText = {
  saved: 'Check status to find your last swap fill from this tab.',
  pending: 'Your last swap fill is pending.',
  unknown: 'The result of your last swap fill is still unknown.',
  replaced: 'Your last swap fill was replaced.',
  expired: 'Your last swap fill expired.',
};

const restoredOfferText = {
  saved: 'Check status for the creation of your last swap offer.',
  pending: 'Creation of your last swap offer is pending.',
  unknown: 'The result of your last offer creation is still unknown.',
  replaced: 'Another proposal replaced this creation attempt.',
  expired: 'The transaction to create this offer expired before inclusion.',
};

function Confirmation({ receipt, label = 'Confirmed' }: { receipt: Receipt; label?: string }) {
  return <p role="status">{label}{receipt.block === undefined ? ' by Guardian' : ` in block ${receipt.block}`}.
    {receipt.block === undefined && ' Check the original operation for its transaction ID and block before paying again.'}
    {receipt.txId && <> <a href={`https://testnet.midenscan.com/tx/${receipt.txId}`} target="_blank" rel="noreferrer">View transaction</a></>}</p>;
}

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
  return <details><summary>Recent confirmed USDCx payments</summary>
    {rows.length ? <ul>{rows.map(row => <li key={`${row.action}:${row.noteId}`}>
      {row.action} {units(row.amount)} · <time dateTime={row.timestamp}>{new Date(row.timestamp).toLocaleString()}</time><br />
      <code>{row.noteId}</code>
    </li>)}</ul> : <p>No recent payments.</p>}
  </details>;
}

type AccountProps = {
  session: MidenSession<ProvingMode>;
  view: View;
  busy: boolean;
  paymentBlocked: boolean;
  canPrepare: boolean;
  refresh(): void;
  openCheckout(): void;
  resendTransaction(txId: string): void;
  retryProof(): void;
  preparePiece(to: string, asset: NonFungibleAsset): void;
};

/** The balance and the state of the last operation. Its receipt always belongs to the operation shown. */
export function Account({ session, view, busy, paymentBlocked, canPrepare, refresh, openCheckout, resendTransaction, retryProof, preparePiece }: AccountProps) {
  const { snapshot, review } = view;
  const resubmission = snapshot?.retrySubmission;
  return <section>
    <h2>Your Miden account</h2>
    <p><code>{session.address}</code></p>
    <p>{snapshot ? units(snapshot.balance) : 'Balance unavailable'}</p>
    <div className="actions"><button className="secondary" disabled={busy} onClick={refresh}>Check status</button>
      <button className="secondary" disabled={paymentBlocked} onClick={openCheckout}>Open merchant checkout</button>
      <a href="https://faucet.testnet.miden.io" target="_blank" rel="noreferrer">Testnet faucet</a></div>
    {view.swapRejected && <p role="status">This wallet declined approval.{!view.swapReceipt && ' Another signer can complete a proposal that was already on Guardian. Check status for that result.'}</p>}
    {view.restoredSwap && view.restoredSwap !== 'confirmed' && <p role="status">{view.swapRejected && view.restoredSwap === 'unknown'
      ? 'The proposal’s status on Miden is still unknown.' : (view.swapKind === 'swap-offer' ? restoredOfferText : restoredSwapText)[view.restoredSwap]}</p>}
    {resumesApproval(view) ? null : view.checkStatus ? <p role="status">{view.swapKind === 'swap-offer' ? 'Check the status of the offer creation.' : 'Check the transaction status before making another payment.'}</p>
      : view.swapReceipt ? <Confirmation receipt={view.swapReceipt} label={view.swapKind === 'swap-offer' ? 'Offer creation confirmed' : undefined} />
      : resubmission ? <div>
        <p>Delivery unconfirmed for <code>{resubmission.txId}</code>. This transaction expires at block {resubmission.txExpiresAt}.</p>
        <button disabled={busy || Boolean(review)} onClick={() => resendTransaction(resubmission.txId)}>Resend this transaction</button>
      </div>
      : snapshot?.retryProof ? <p>Proof pending. <button disabled={busy || Boolean(review)} onClick={retryProof}>Retry proof</button></p>
      : snapshot?.pending ? <p role="status"><PendingUpdate snapshot={snapshot} operations={view.originalOperations} /></p>
      : snapshot?.expired ? <p role="status">Transaction expired.</p>
      : snapshot?.receipt && <Confirmation receipt={snapshot.receipt} label={view.returnClaim?.proposalId === snapshot.receipt.proposalId ? 'Return claim confirmed' : undefined} />}
    {view.unresolvedProposal && view.unresolvedProposal !== snapshot?.receipt?.proposalId &&
      <p role="status">Operation <code>{view.unresolvedProposal}</code> is unresolved. Check its saved record and confirm the outcome with the recipient before paying again.</p>}
    {snapshot?.recoveryIncomplete && <p role="status">{recoveryStatus(snapshot.recoveryError, 'Check status')}</p>}
    <Suspense fallback={null}><NonFungibleInventory key={session.id} accountId={session.id} snapshot={snapshot} disabled={!canPrepare}
      prepare={preparePiece} /></Suspense>
    {snapshot?.historyUnavailable ? <p role="status">Payment history is temporarily unavailable. Select Check status to retry.</p>
      : snapshot && <RecentActivity snapshot={snapshot} tokenId={session.tokenId} />}
  </section>;
}
