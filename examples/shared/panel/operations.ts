import type { MidenSession, ProvingMode } from '@gotty/miden';
import { ApprovalPublicationError, WalletRequestError } from '@gotty/miden/miden/errors';
import { isIncludedReceipt } from '@gotty/miden/operations';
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
      // Refresh already reconciles an in-flight submission. Only a matching Guardian
      // receipt can be enriched with a block and transaction link below.
      if (payment && snapshot.receipt?.proposalId !== payment.handle.proposalId) {
        update(current, { snapshot: { ...snapshot, receipt: payment.receipt }, checkStatus: false });
        return;
      }
      const showSnapshot = (receipt = snapshot.receipt) => update(current, {
        snapshot: { ...snapshot, receipt }, checkStatus: false,
      });
      if (!payment) {
        showSnapshot();
        return;
      }
      if (snapshot.receipt && isIncludedReceipt(payment.handle, snapshot.receipt)) {
        payment.receipt = snapshot.receipt;
        showSnapshot(payment.receipt);
        return;
      }
      if (!payment.handle.txId) {
        showSnapshot({ proposalId: payment.handle.proposalId });
        return;
      }
      if (!payment.receipt) {
        // Show the latest balance and height even if the separate receipt lookup fails.
        update(current, { snapshot: { ...snapshot, receipt: undefined }, checkStatus: true });
        const status = await session.getOperationStatus(payment.handle);
        if (current.payment !== payment) return;
        if (status.status === 'confirmed' && isIncludedReceipt(payment.handle, status.receipt)) {
          payment.receipt = status.receipt;
        }
      }
      showSnapshot(payment.receipt ?? { proposalId: payment.handle.proposalId });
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
      update(current, { checkStatus: true, swapKind: current.swapKind, returnClaim, restoredSwap: undefined, swapReceipt: undefined, swapRejected: false, replacement: undefined,
        snapshot: view.snapshot && { ...view.snapshot, receipt: undefined } });
      let keepSignedReview = false;
      try {
        if (resuming && view.restoredApprovalId !== review.id) await session.resumeSignedApproval(review.id, current.lifetime.signal);
        else await session.authorize(review.id, current.lifetime.signal);
      }
      catch (error) {
        if (error instanceof ApprovalPublicationError && error.proposalId === review.id &&
            !session.signal.aborted && !current.lifetime.signal.aborted) {
          keepSignedReview = true;
          update(current, { signedReviewId: review.id });
          return;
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
