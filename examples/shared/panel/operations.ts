import type { AccountSnapshot, MidenSession, ProvingMode } from '@gotty/miden';
import { WalletRequestError } from '@gotty/miden/miden/errors';
import { isIncludedReceipt } from '@gotty/miden/operations';
import { approvalAttempt } from '../approvalAttempt';
import { isSwap, resumesApproval, type Binding, type PanelReview, type TrackedOperation } from './state';
import { readSwap, saveSwap, SwapSaveError, type StoredSwap } from './swapCheckpoint';
import type { Panel } from './useMidenPanel';

/** Authorize a reviewed operation, then follow that same operation until it settles. */
export function operationActions({ address, view, update, run }: Panel) {
  const { review, replacement, snapshot } = view;
  const resumeApproval = resumesApproval(view);

  async function checkSwap(session: MidenSession<ProvingMode>, current: Binding, payment: TrackedOperation) {
    const { handle } = payment;
    const [account, lookup] = await Promise.allSettled([
      session.refresh(),
      payment.receipt?.block !== undefined ? undefined : session.getOperationStatus(handle),
    ]);
    const result = lookup.status === 'fulfilled' ? lookup.value : undefined;
    const wrongProposal = result?.status === 'confirmed' && result.receipt.proposalId !== handle.proposalId;
    const sources = [account.status === 'fulfilled' ? account.value.receipt : undefined,
      result?.status === 'confirmed' ? result.receipt : undefined];
    for (const receipt of sources) {
      if (receipt?.proposalId !== handle.proposalId) continue;
      if (isIncludedReceipt(handle, receipt)) payment.receipt = receipt;
      else payment.receipt ??= { proposalId: handle.proposalId };
    }
    // Rechecking a swap during a review must not erase an unrelated transfer.
    const previous = view.review ? view.snapshot?.receipt : undefined;
    const transferReceipt = previous?.proposalId === handle.proposalId ? undefined : previous;
    const checked = account.status === 'fulfilled' && lookup.status === 'fulfilled' && !wrongProposal;
    update(current, {
      ...(account.status === 'fulfilled' && { snapshot: { ...account.value, receipt: transferReceipt } }),
      swapReceipt: payment.receipt, checkStatus: view.checkStatus && !checked,
      ...(payment.receipt ? { restoredSwap: 'confirmed' } : result && !wrongProposal && { restoredSwap: result.status }),
    });
    if (wrongProposal) throw new Error('The saved swap receipt has a different proposal ID.');
    if (lookup.status === 'rejected') throw lookup.reason;
    if (account.status === 'rejected') throw account.reason;
  }

  async function checkPayment(session: MidenSession<ProvingMode>, current: Binding, payment: TrackedOperation, snapshot: AccountSnapshot) {
    const { handle } = payment;
    const matching = snapshot.receipt?.proposalId === handle.proposalId ? snapshot.receipt : undefined;
    if (matching && isIncludedReceipt(handle, matching)) payment.receipt = matching;
    const show = (receipt = payment.receipt, unresolved = false) => update(current, {
      snapshot: { ...snapshot, receipt, expired: receipt || unresolved ? false : snapshot.expired },
      checkStatus: false, unresolvedProposal: unresolved ? handle.proposalId : undefined,
    });
    // A pending refresh already reconciled the live attempt. Preserve its explicit proof and resend actions.
    if (payment.receipt?.block !== undefined || snapshot.pending || snapshot.retryProof || snapshot.retrySubmission) {
      show();
      return;
    }
    // Account refresh can return an earlier order's receipt. Look up this handle even if the two differ.
    update(current, { snapshot: { ...snapshot, receipt: undefined }, checkStatus: true });
    const result = await session.getOperationStatus(handle);
    if (current.payment !== payment) return;
    if (result.status === 'confirmed') {
      if (result.receipt.proposalId !== handle.proposalId) throw new Error('The saved receipt has a different proposal ID.');
      payment.receipt = isIncludedReceipt(handle, result.receipt) ? result.receipt : { proposalId: handle.proposalId };
    } else if (matching) {
      payment.receipt ??= { proposalId: handle.proposalId };
    }
    show(payment.receipt, !payment.receipt && (result.status === 'unknown' || result.status === 'pending'));
  }

  function refresh() {
    void run('Checking Miden…', async (session, current) => {
      const payment = current.payment;
      // A previous swap can settle while another unsigned review is open.
      // Leave a signed approval or an explicit replacement decision untouched.
      if (payment && current.swapProposalId === payment.handle.proposalId &&
          !resumeApproval && !replacement && payment.handle.proposalId !== review?.id) {
        await checkSwap(session, current, payment);
        return;
      }
      if (review) {
        const account = await session.refresh();
        update(current, { snapshot: { ...account, receipt: view.snapshot?.receipt } });
        return;
      }
      const snapshot = await session.refresh();
      if (payment) await checkPayment(session, current, payment, snapshot);
      else update(current, { snapshot, checkStatus: false });
    });
  }
  function resendTransaction(txId: string) {
    void run('Resending transaction…', async (session, current) => {
      update(current, { checkStatus: true, snapshot: snapshot && { ...snapshot, retrySubmission: undefined } });
      await session.retrySubmission(txId, current.lifetime.signal);
    });
  }
  function retryProof() {
    void run('Retrying proof…', async (session, current) => {
      update(current, { checkStatus: true });
      await session.retryProof(current.lifetime.signal);
    });
  }
  function authorize(review: PanelReview, replaceId?: string) {
    const resuming = view.signedReviewId === review.id;
    void run(resuming ? 'Checking the signed approval with Guardian…' : 'Authorizing and submitting…', async (session, current) => {
      if (isSwap(review)) {
        let saved: StoredSwap | undefined;
        try { saved = readSwap(address, session.id); } catch {
          if (resuming) throw new Error('The saved swap checkpoint is unavailable. Try again when this tab can read its storage.');
          throw new SwapSaveError(true);
        }
        const terminal = saved && current.payment?.handle.proposalId === saved.proposalId && current.swapProposalId === saved.proposalId &&
          (current.payment.receipt || view.restoredSwap === 'expired' || view.restoredSwap === 'replaced');
        if (saved && saved.proposalId !== review.id && saved.proposalId !== replaceId && !terminal) {
          update(current, { replacement: saved });
          return;
        }
        current.previousSwapId = saved?.proposalId;
      }
      current.privateClaim = review.kind === 'claim' && ('assets' in review || 'asset' in review) ? review.operation : undefined;
      current.privateSend = review.kind === 'send' && ('assets' in review || 'asset' in review) ? review : undefined;
      const previousSwap = current.swapProposalId;
      const previousKind = current.swapKind;
      current.swapProposalId = isSwap(review) ? review.id : undefined;
      current.swapKind = isSwap(review) ? review.kind : undefined;
      const returnResult = view.checkedReturn?.result;
      const returnClaim = review.kind === 'claim' && 'faucetId' in review && returnResult?.status === 'imported' && returnResult.noteId === review.noteId
        ? { proposalId: review.id, noteId: review.noteId } : undefined;
      update(current, { checkStatus: true, unresolvedProposal: undefined, swapKind: current.swapKind, returnClaim, restoredSwap: undefined, swapReceipt: undefined, swapRejected: false, replacement: undefined,
        snapshot: view.snapshot && { ...view.snapshot, receipt: undefined } });
      let keepSignedReview = false;
      const { progress, retained } = approvalAttempt(session.signal, current.lifetime.signal);
      try {
        if (resuming && view.restoredApprovalId !== review.id) await session.resumeSignedApproval(review.id, current.lifetime.signal, progress);
        else await session.authorize(review.id, current.lifetime.signal, progress);
      }
      catch (error) {
        const reason = retained(error, review.id, resuming);
        if (reason) {
          keepSignedReview = true;
          if (reason === 'publication') {
            update(current, { signedReviewId: review.id });
            return;
          }
          // Startup precedes checkpointing. Restore any previous swap below and surface the error.
        }
        if (resuming && error instanceof SwapSaveError && error.beforeApproval) {
          throw new Error('The tab could not save the checkpoint for this signed approval. Check its status.', { cause: error });
        }
        if (isSwap(review) && (current.payment?.handle.proposalId !== review.id || (error instanceof SwapSaveError && error.beforeApproval))) {
          current.swapProposalId = previousSwap;
          current.swapKind = previousKind;
          update(current, { swapKind: previousKind, checkStatus: false, restoredSwap: view.restoredSwap, swapReceipt: view.swapReceipt, swapRejected: view.swapRejected });
        } else if (!resuming && !(error instanceof Error)) {
          // A saved proposal can outlive the prompt. Only a typed rejection establishes a refusal.
          throw new Error('We couldn’t confirm the result. The wallet request may have been declined or interrupted.', { cause: error });
        }
        if (!isSwap(review) || !(error instanceof WalletRequestError) || error.code !== 'wallet_request_rejected') throw error;
        update(current, { checkStatus: false, swapRejected: true });
        const handle = current.payment?.handle;
        if (handle?.proposalId === review.id) {
          try {
            const saved = readSwap(address, handle.accountId);
            if (saved?.proposalId !== review.id) throw new Error('The saved swap changed.', { cause: error });
            saveSwap(address, handle.accountId, { ...saved, locallyRejected: true });
          }
          catch (failure) { throw new Error('This wallet declined approval. The tab could not save that decision.', { cause: failure }); }
        }
      } finally {
        if (!keepSignedReview) {
          session.cancelReview(review.id);
          update(current, { review: undefined, signedReviewId: undefined, restoredApprovalId: undefined });
        }
      }
    });
  }

  return { refresh, resendTransaction, retryProof, authorize };
}
