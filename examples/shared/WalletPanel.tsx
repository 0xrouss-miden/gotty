import { useState } from 'react';
import { midenTestnet } from '@gotty/miden';
import { CandidateRecovery } from './CandidateRecovery';
import { DownloadOperationHandle } from './DownloadOperationHandle';
import { FungibleClaimForm } from './FungibleClaim';
import { OperationTracker } from './FungibleClaimStatus';
import { FungibleSendForm, PrivateSendRecovery } from './FungibleSend';
import { NonFungibleClaimForm } from './NonFungibleClaim';
import { PaymentCheckout } from './PaymentCheckout';
import { ProvingChoice } from './Proving';
import { RecallablePayments } from './RecallablePayments';
import { SwapOfferForm } from './SwapFill';
import { MakerForm, MakerRecovery, VerifyMakerBackup } from './SwapMaker';
import { Account } from './panel/Account';
import { Consent } from './panel/Consent';
import { operationActions } from './panel/operations';
import { Review } from './panel/Review';
import { units } from './panel/state';
import { swapActions } from './panel/swaps';
import { transferActions } from './panel/transfers';
import { useMidenPanel, type HostWallet } from './panel/useMidenPanel';

type Props = HostWallet & { disconnectLabel: string };

export function WalletPanel({ address, profile, source, getWallet, disconnect, disconnectLabel }: Props) {
  const panel = useMidenPanel({ address, profile, source, getWallet, disconnect });
  const { binding, chosenId, view, setView, proving, setProving, rememberOperation, connect, cancelConnection, leaveHost, run } = panel;
  const { send, claim, preparePrivateSend, restorePrivateSend, prepareNonFungibleClaim, prepareFungibleClaim } = transferActions(panel);
  const {
    prepareSwap, createOffer, lookupReturn, verifyCreation, selectRecovery, restoreCreation, keepPreviousSwap, submittedCreation, share,
  } = swapActions(panel);
  const { refresh, resendTransaction, retryProof, authorize } = operationActions(panel);
  const [recallActive, setRecallActive] = useState(false);

  const { session, snapshot, review, stage, consent } = view;
  const busy = Boolean(stage) || recallActive;
  const paymentBlocked = busy || Boolean(review || view.checkStatus);
  const canPrepare = Boolean(session && snapshot && !snapshot.pending && !paymentBlocked);
  return <>
    <section>
      <h2>Connected Ethereum wallet</h2>
      <p><code>{address}</code></p>
      {!session && !view.leaving && <ProvingChoice mode={proving} remoteUrl={midenTestnet.proverUrl} disabled={busy} onChange={setProving} />}
      <div className="actions">
        {!session && !busy && <button onClick={() => void connect()}>{chosenId.current ? 'Reconnect to Miden' : 'Connect to Miden'}</button>}
        {!session && busy && !view.leaving && <button className="secondary" onClick={cancelConnection}>Cancel connection</button>}
        <button className="secondary" disabled={view.leaving} onClick={() => void leaveHost()}>{disconnectLabel}</button>
      </div>
    </section>
    {stage && <p role="status">{stage}</p>}
    {view.error && <p role="alert">{view.error}</p>}
    {consent && session && <Consent consent={consent} tokenId={session.tokenId} />}
    {view.backupPrompt && <VerifyMakerBackup key={view.backupPrompt.noteId} prompt={view.backupPrompt} />}
    {view.picker && <section><h2>Choose a Miden account</h2>
      {view.picker.ids.map(id => <p key={id}><button className="secondary" onClick={() => view.picker?.choose(id)}><code>{id}</code></button></p>)}
    </section>}
    {!session && snapshot && <p>Your last known balance was {units(snapshot.balance)}. Reconnect to update it.</p>}
    {session && view.checkoutOpen && view.checkoutJournal && <PaymentCheckout session={session} ethereumAddress={address} journal={view.checkoutJournal}
      onApprove={operation => {
        const current = binding.current;
        if (current?.session === session) {
          (current.checkoutProposals ??= new Map()).set(operation.proposalId, operation.nonce);
          rememberOperation(current, operation);
        }
      }} onClose={() => {
        setView(v => ({ ...v, checkoutOpen: false, checkStatus: true }));
        void run('Refreshing the account after checkout…', async (active, current) => {
          const snapshot = await active.refresh();
          panel.update(current, { snapshot, checkStatus: false });
        });
      }} />}
    {session && !view.checkoutOpen && <>
      <Account session={session} view={view} busy={busy} paymentBlocked={paymentBlocked} canPrepare={canPrepare} refresh={refresh}
        openCheckout={() => setView(v => ({ ...v, checkoutOpen: true }))} resendTransaction={resendTransaction} retryProof={retryProof}
        preparePiece={(to, asset) => preparePrivateSend(to, { asset })} />
      {view.transferReadFailed && <p role="alert">This browser could not load saved transfers and claims. Reconnect or import an operation handle.</p>}
      <OperationTracker ordinary session={session} handles={view.transfers ?? []} disabled={busy || Boolean(review)} />
      {review ? <Review session={session} view={view} review={review} proving={proving} busy={busy} authorize={authorize}
        keepPreviousSwap={keepPreviousSwap} cancel={() => {
          session.cancelReview(review.id);
          setView(v => ({ ...v, review: undefined, signedReviewId: undefined, restoredApprovalId: undefined }));
        }} /> : <>
        <section><h2>Send USDCx</h2><form onSubmit={send}>
          <label>Recipient Miden address<input name="recipient" placeholder="mtst1…" autoComplete="off" disabled={!canPrepare} required /></label>
          <label>Amount in USDCx<input name="amount" inputMode="decimal" placeholder="1.00" disabled={!canPrepare} required /></label>
          <button disabled={!canPrepare}>Review transfer</button>
        </form></section>
        <FungibleSendForm disabled={!canPrepare} prepare={(to, assets) => preparePrivateSend(to, { assets })} />
        <FungibleClaimForm disabled={!canPrepare} prepare={prepareFungibleClaim} />
        <NonFungibleClaimForm key={session.id} accountId={session.id} signal={session.signal} disabled={!canPrepare} prepare={prepareNonFungibleClaim} />
        <SwapOfferForm disabled={!canPrepare} prepare={prepareSwap} />
        <MakerForm disabled={!canPrepare} tokenId={session.tokenId} prepare={createOffer} />
        <MakerRecovery disabled={busy} canClaim={canPrepare} tokenId={session.tokenId} lookup={lookupReturn} restore={restoreCreation}
          onSelect={selectRecovery} creation={submittedCreation ?? view.makerOperation} fileError={view.makerError}
          claimedNoteId={view.returnClaim && snapshot?.receipt?.proposalId === view.returnClaim.proposalId ? view.returnClaim.noteId : undefined}
          claim={claim} verifyCreation={verifyCreation} checked={view.checkedReturn} share={share} creationStatus={view.restoredCreation} />
        {view.makerOperation && <p><DownloadOperationHandle handle={view.makerOperation} accountId={session.id}>Download swap creation operation handle</DownloadOperationHandle></p>}
        <section><h2>Notes to claim</h2>
          {Boolean(snapshot?.notes.length) && <p>Approving a new claim shares the note with Guardian.</p>}
          {snapshot?.notes.length ? <ul>{snapshot.notes.map(note => <li key={note.id}>{note.visibility === 'private' ? 'Private note · ' : ''}{units(note.amount)} from <code>{note.sender}</code>{' '}
            <button disabled={!canPrepare} onClick={() => claim(note.id)}>Review claim</button>
          </li>)}</ul> : <p>{!snapshot ? 'Check status to load notes.' : snapshot.recoveryError ? 'Some notes may still be missing.'
            : snapshot.recoveryIncomplete ? 'Checking for notes…' : 'No claimable notes.'}</p>}
        </section>
      </>}
      {binding.current?.recallJournal && <RecallablePayments key={address + session.id} wallet={address} session={session} journal={binding.current.recallJournal}
        observedBlock={snapshot?.syncHeight} disabled={Boolean(stage || review)} canPrepare={canPrepare} onActiveChange={setRecallActive} />}
      <PrivateSendRecovery key={session.id} wallet={address} session={session} latest={view.latestSend} disabled={busy || Boolean(review)} restore={restorePrivateSend} />
      <OperationTracker session={session} handles={view.claimHandles ?? []} disabled={busy || Boolean(review)} />
      <CandidateRecovery key={`${address}:${session.id}`} wallet={address} session={session} savedOperations={view.originalOperations} disabled={busy || Boolean(review)}
        canonicalNonce={snapshot?.guardian.nonce} runOwnerAction={action => run('Requesting candidate abandonment…', active => active === session ? action() : Promise.resolve())} />
    </>}
  </>;
}
