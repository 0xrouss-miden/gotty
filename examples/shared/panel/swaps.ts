import type { OperationHandle, SwapAsset, SwapOfferFiles } from '@gotty/miden';
import { mergeOperationHandle, parseOperationHandle } from '@gotty/miden/operations';
import { makeBackup, readBackup, sameBytes } from '../swapBackup';
import type { CheckedReturn, ReturnDisclosure } from '../SwapMaker';
import { message, type Binding, type PanelReview } from './state';
import { operationHandle, readSwap, type StoredSwap } from './swapCheckpoint';
import type { Panel } from './useMidenPanel';

/** Fill an offer, create one with a verified backup, or recover its creation and return. */
export function swapActions({ address, binding, view, update, run, ask, withDisclosure, preparePrivateReview }: Panel) {
  function prepareSwap(noteId: string, file: File) {
    void run('Reading private swap offer…', async (session, current) => {
      const noteBytes = new Uint8Array(await file.arrayBuffer());
      current.lifetime.signal.throwIfAborted();
      session.signal.throwIfAborted();
      await preparePrivateReview(current, confirmDisclosure => session.prepareSwapFill({ noteId, noteBytes, confirmDisclosure }));
    });
  }
  async function saveMakerFiles(current: Binding, operation: OperationHandle | undefined, files: SwapOfferFiles, signal: AbortSignal) {
    signal.throwIfAborted();
    if (binding.current !== current || !operation || operation.proposalId !== files.proposalId || operation.accountId !== files.makerId) {
      throw new Error('The maker backup does not match the reviewed proposal.');
    }
    const previous = current.savedMaker;
    if (previous?.proposalId === files.proposalId) {
      if (previous.noteId !== files.noteId || previous.offer.faucetId !== files.offer.faucetId || previous.offer.amount !== files.offer.amount ||
          previous.request.faucetId !== files.request.faucetId || previous.request.amount !== files.request.amount ||
          !sameBytes(previous.offerFile, files.offerFile) || !sameBytes(previous.returnFile, files.returnFile)) {
        throw new Error('The files for this signed offer have changed.');
      }
      return;
    }
    const copy = { ...files, offer: { ...files.offer }, request: { ...files.request },
      offerFile: Uint8Array.from(files.offerFile), returnFile: Uint8Array.from(files.returnFile) };
    const blob = makeBackup({ files: copy, operation });
    const verified = await ask(current, signal, decide => ({ backupPrompt: { blob, noteId: copy.noteId, decide } }), { backupPrompt: undefined });
    signal.throwIfAborted();
    if (!verified) throw new Error('Backup cancelled before wallet approval.');
    current.savedMaker = copy;
    update(current, { savedMaker: copy, checkedReturn: undefined, restoredCreation: undefined });
  }
  function createOffer(offer: SwapAsset, request: SwapAsset) {
    void run('Preparing private offer…', (session, current) => preparePrivateReview(current, async confirmDisclosure => {
      let operation: OperationHandle | undefined;
      const review = await session.prepareSwapOffer({ offer, request, confirmDisclosure,
        saveOfferFiles: (files, signal) => saveMakerFiles(current, operation, files, signal) });
      operation = review.operation;
      return review;
    }));
  }
  function lookupReturn(file: File) {
    void run('Checking the private offer and return…', async (session, current) => {
      const previous = view.checkedReturn?.source === file ? view.checkedReturn : undefined;
      const { files, operation } = previous ?? await readBackup(file, session.id);
      if (current.recoveryFile !== file) return;
      session.signal.throwIfAborted();
      let terms: ReturnDisclosure | undefined;
      const result = await withDisclosure(current, confirm => session.importSwapReturn({
        noteId: files.noteId, offerFile: files.offerFile, returnFile: files.returnFile,
        confirmDisclosure(details, signal) { terms = details; return confirm(details, signal); },
      }));
      if (result && terms && current.recoveryFile === file) {
        update(current, { checkedReturn: { source: file, operation, files, terms, result, verifiedCreation: previous?.verifiedCreation } });
      }
    });
  }
  function verifyCreation(checked: CheckedReturn) {
    void run('Checking the creation with Guardian…', async (session, current) => {
      if (current.recoveryFile !== checked.source || checked.result.status !== 'awaiting-fill' || checked.verifiedCreation) return;
      const verified = await session.verifySwapOfferCreation(checked.operation, checked.terms.noteId);
      if (current.recoveryFile !== checked.source) return;
      if (!verified) throw new Error('Guardian could not confirm that the saved creation issued this offer. The file is unavailable to share.');
      update(current, { checkedReturn: { ...checked, verifiedCreation: true } });
    });
  }
  function selectRecovery(file?: File) {
    const current = binding.current;
    if (!current) return;
    current.recoveryFile = file;
    update(current, { checkedReturn: undefined, restoredCreation: undefined, savedMaker: undefined,
      makerOperation: undefined, makerError: undefined });
    const session = current.session;
    if (!file || !session) return;
    const selected = () => current.recoveryFile === file && !session.signal.aborted;
    void readBackup(file, session.id).then(({ operation }) => {
      if (!selected()) return;
      let makerOperation: OperationHandle;
      try { makerOperation = parseOperationHandle(operation, session.id); }
      catch {
        update(current, { makerError: 'The creation record is invalid. Choose the original maker recovery file for this account.' });
        return;
      }
      update(current, { makerOperation });
    }).catch(error => {
      if (selected()) update(current, { makerError: message(error) });
    });
  }
  // Keep downloads tied to the selected file, even when this tab knows a later transaction.
  const submittedCreation = view.originalOperations?.find(item =>
    item.txId && item.proposalId === view.makerOperation?.proposalId);

  function restoreCreation(file: File) {
    void run('Looking for the signed offer creation…', async (session, current) => {
      const { operation, files } = await readBackup(file, session.id);
      if (current.recoveryFile !== file) return;
      session.signal.throwIfAborted();
      const saved = readSwap(address, session.id);
      // A proposal-only tab record must not upgrade an incomplete file or hide a submitted transaction.
      const submitted = saved?.proposalId === operation.proposalId && saved.txId ? operationHandle(saved) : submittedCreation;
      const handle = submitted && operation.txId ? mergeOperationHandle(submitted, operation) : submitted ?? operation;
      const showStatus = async () => {
        const status = await session.getOperationStatus(handle);
        if (current.recoveryFile !== file) return;
        if (status.status === 'confirmed' && status.receipt.proposalId !== handle.proposalId) throw new Error('The saved creation has a different receipt.');
        update(current, { restoredCreation: { id: handle.proposalId, status: status.status } });
      };
      const terminal = current.swapProposalId === handle.proposalId && (view.restoredSwap === 'expired' || view.restoredSwap === 'replaced');
      if (handle.txId || handle.approvalExpiresAt === undefined || terminal || view.swapReceipt?.proposalId === handle.proposalId) {
        await showStatus();
        return;
      }
      let consented = false;
      try {
        const review = await withDisclosure(current, confirm => session.restoreSwapOffer({ operation: handle, files,
          confirmDisclosure: async (details, signal) => { consented = await confirm(details, signal); return consented; } }), true);
        if (review && current.recoveryFile !== file) { session.cancelReview(review.id); return; }
        if (review) {
          current.savedMaker = files;
          update(current, { review, signedReviewId: review.id, restoredApprovalId: review.id, savedMaker: files, checkedReturn: undefined, restoredCreation: undefined });
        }
      } catch (error) {
        if (consented && !session.signal.aborted) {
          try { await showStatus(); }
          catch (lookupError) { throw new Error(`${message(error)} Status lookup also failed. ${message(lookupError)}`, { cause: lookupError }); }
        }
        throw error;
      }
    });
  }
  function keepPreviousSwap(review: PanelReview, saved: StoredSwap) {
    const current = binding.current;
    if (!current?.session || current.busy) return;
    current.session.cancelReview(review.id);
    const handle = operationHandle(saved);
    if (current.payment?.handle.proposalId !== handle.proposalId) current.payment = { handle };
    current.swapProposalId = handle.proposalId;
    current.swapKind = saved.swapKind ?? 'swap-fill';
    update(current, { swapKind: current.swapKind, review: undefined, signedReviewId: undefined, restoredApprovalId: undefined, replacement: undefined, checkStatus: false, swapRejected: saved.locallyRejected,
      swapReceipt: current.payment.receipt, restoredSwap: current.payment.receipt ? 'confirmed' : 'saved' });
  }
  const share = view.checkedReturn
    ? view.checkedReturn.result.status === 'awaiting-fill' && view.checkedReturn.verifiedCreation
      ? { noteId: view.checkedReturn.terms.noteId, offerFile: view.checkedReturn.files.offerFile } : undefined
    : view.savedMaker && view.swapReceipt?.proposalId === view.savedMaker.proposalId && view.swapReceipt.block !== undefined ? view.savedMaker : undefined;

  return {
    prepareSwap, createOffer, lookupReturn, verifyCreation, selectRecovery, restoreCreation, keepPreviousSwap,
    submittedCreation, share,
  };
}
