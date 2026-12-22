import type { MidenSession, ProvingMode } from '@gotty/miden';
import { signingClosed } from '../ApprovalWindow';
import { DownloadOperationHandle } from '../DownloadOperationHandle';
import { PrivateAssetClaimTerms } from '../FungibleClaim';
import { PrivateSendTerms } from '../FungibleSend';
import { AssetAmount, SwapReviewTerms } from '../SwapFill';
import { MakerReview } from '../SwapMaker';
import { resumesApproval, type PanelReview, type View } from './state';
import type { StoredSwap } from './swapCheckpoint';

type ReviewProps = {
  session: MidenSession<ProvingMode>;
  view: View;
  review: PanelReview;
  proving: ProvingMode;
  busy: boolean;
  authorize(review: PanelReview, replaceId?: string): void;
  keepPreviousSwap(review: PanelReview, saved: StoredSwap): void;
  cancel(): void;
};

/** The exact terms the wallet is about to sign, or a signed approval waiting for Guardian. */
export function Review({ session, view, review, proving, busy, authorize, keepPreviousSwap, cancel }: ReviewProps) {
  const { snapshot, replacement } = view;
  const resumeApproval = resumesApproval(view);
  const stale = signingClosed(review.expiresAt, snapshot?.syncHeight);
  const approvalDisabled = busy || stale || (!resumeApproval && snapshot?.pending);
  return <section aria-labelledby="operation-review-title">
    {review.kind === 'swap-fill' ? <SwapReviewTerms review={review} tokenId={session.tokenId} />
      : review.kind === 'swap-offer' ? <MakerReview review={review} tokenId={session.tokenId} />
      : ('assets' in review || 'asset' in review) && review.kind === 'send' ? <PrivateSendTerms review={review} tokenId={session.tokenId} />
      : 'assets' in review || 'asset' in review ? <PrivateAssetClaimTerms review={review} tokenId={session.tokenId} /> : <>
      <h2 id="operation-review-title">{review.kind === 'send' ? 'Review public transfer' : 'Review note claim'}</h2>
      <dl><dt>Amount</dt><dd><AssetAmount asset={{ faucetId: review.faucetId, amount: review.amount }} tokenId={session.tokenId} /></dd><dt>Recipient</dt><dd><code>{review.kind === 'send' ? review.recipient : session.address}</code></dd>
      {review.kind === 'claim' && <><dt>Note ID</dt><dd><code>{review.noteId}</code></dd></>}
      <dt>Fee</dt><dd><AssetAmount asset={{ faucetId: review.feeFaucetId, amount: review.fee }} tokenId={session.tokenId} /></dd>
      <dt>Proving</dt><dd>{(session.proving ?? proving) === 'local' ? 'This browser' : 'Remote prover'}</dd>
      {review.expiresAt !== undefined && <><dt>Approval expires at block</dt><dd>{review.expiresAt}</dd></>}</dl></>}
    {stale && <p role="alert">This approval window has closed. {replacement
      ? 'Keep the previous swap and check its status.'
      : resumeApproval ? <>Close the review and check the status of signed proposal <code>{review.id}</code>.</>
      : 'Cancel the review and check the account before continuing.'}</p>}
    <p><DownloadOperationHandle handle={review.operation} accountId={session.id}>Download reviewed operation handle</DownloadOperationHandle></p>
    {review.kind === 'swap-offer' && !resumeApproval && <p>Save and verify your private maker backup before your wallet signs.</p>}
    {resumeApproval && !stale && (view.restoredApprovalId === review.id
      ? <p role="status">Guardian has the recorded approval for <code>{review.id}</code>.{!replacement && ' Resume to continue with the existing signature.'}</p>
      : <p role="status">Your wallet signed proposal <code>{review.id}</code>. Guardian has not confirmed that it received the approval.{!replacement && ' Resume to continue with the same signature.'}</p>)}
    {replacement ? <div role="group" aria-labelledby="replace-swap-title">
      <h3 id="replace-swap-title">Replace saved swap tracking?</h3>
      <p>This tab tracks one swap. Authorizing this offer replaces the saved lookup for proposal <code>{replacement.proposalId}</code>.</p>
      <div className="actions"><button className="secondary" disabled={busy} onClick={() => keepPreviousSwap(review, replacement)}>Keep previous swap</button>
        <button disabled={approvalDisabled} onClick={() => authorize(review, replacement.proposalId)}>Replace and authorize</button></div>
    </div> : <div className="actions"><button disabled={approvalDisabled} onClick={() => authorize(review)}>{resumeApproval ? 'Resume signed approval' : 'Authorize with wallet'}</button>
      <button className="secondary" disabled={busy} onClick={cancel}>{resumeApproval && stale ? 'Close' : 'Cancel'}</button></div>}
  </section>;
}
