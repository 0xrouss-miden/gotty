import type { OperationHandle } from '@gotty/miden';
import type { createPaymentJournal } from '@gotty/miden/dapp';
import { mergeClaimHandle, saveClaimHandles } from '../FungibleClaimStatus';
import { saveSendBackup } from '../fungibleSendBackup';
import type { RecallJournal } from '../recallablePaymentRecord';
import type { Binding, View } from './state';
import { operationHandle, readSwap, saveSwap, SwapSaveError } from './swapCheckpoint';
import { saveTransfer } from './transferCheckpoint';

type Target = {
  address: string;
  current: Binding;
  recallJournal: RecallJournal;
  checkoutJournal: ReturnType<typeof createPaymentJournal>;
  update(current: Binding, change: Partial<View>): void;
  rememberOperation(current: Binding, handle: OperationHandle): void;
};

/** Save an operation where its own recovery form reads it. The SDK waits for this before signing and again before broadcasting. */
export async function saveCheckpoint(handle: OperationHandle, operationSignal: AbortSignal,
  { address, current, recallJournal, checkoutJournal, update, rememberOperation }: Target) {
  operationSignal.throwIfAborted();
  const recall = await recallJournal.update(handle, operationSignal);
  operationSignal.throwIfAborted();
  if (current.checkoutProposals?.get(handle.proposalId) === handle.nonce) {
    rememberOperation(current, handle);
    await checkoutJournal.onOperationUpdate(handle, operationSignal);
    return;
  }
  if (current.privateSend?.id === handle.proposalId) {
    const saved = await saveSendBackup(address, handle, operationSignal, current.privateSend);
    current.payment = { handle: saved.operation };
    update(current, { latestSend: saved });
    return;
  }
  if (current.privateClaim?.proposalId === handle.proposalId && current.privateClaim.nonce === handle.nonce) {
    const handles = mergeClaimHandle(current.claimHandles ?? [], handle);
    current.claimHandles = handles;
    current.payment = { handle: handles[0] };
    update(current, { claimHandles: handles });
    try { saveClaimHandles(address, handle.accountId, handles); }
    catch { throw new Error(handle.txId
      ? 'The signed claim stopped before broadcast because the transaction ID could not be saved. Download the operation handle to check its status.'
      : 'The claim stopped before requesting a new approval because its operation handle could not be saved.'); }
    return;
  }
  if (handle.proposalId !== current.swapProposalId) {
    let saved = handle;
    if (!recall) {
      try { saved = await saveTransfer(address, handle, operationSignal); }
      catch (cause) {
        operationSignal.throwIfAborted();
        throw new Error(handle.txId
          ? 'Stopped before broadcast. This browser could not save the transaction ID. Check the original proposal.'
          : 'Stopped before requesting approval. This browser could not save the operation.', { cause });
      }
      operationSignal.throwIfAborted();
      current.transfers = [saved, ...(current.transfers ?? []).filter(item => item.proposalId !== saved.proposalId)];
      update(current, { transfers: current.transfers });
    }
    rememberOperation(current, saved);
    current.payment = { handle: saved };
    return;
  }
  rememberOperation(current, handle);
  try {
    const saved = readSwap(address, handle.accountId);
    if (saved && saved.proposalId !== handle.proposalId && saved.proposalId !== current.previousSwapId) {
      throw new Error('Another swap is being tracked in this tab.');
    }
    // Reopening the same proposal must retain an already saved transaction ID.
    const checkpoint = saved?.proposalId === handle.proposalId && saved.txId && !handle.txId ? operationHandle(saved) : handle;
    saveSwap(address, handle.accountId, current.swapKind === 'swap-offer' ? { ...checkpoint, swapKind: 'swap-offer' } : checkpoint);
    const tracked = current.payment;
    const sameTransaction = tracked?.handle.proposalId === checkpoint.proposalId && tracked.handle.txId === checkpoint.txId;
    current.payment = { handle: checkpoint, receipt: sameTransaction ? tracked.receipt : undefined };
  } catch { throw new SwapSaveError(!handle.txId); }
}
