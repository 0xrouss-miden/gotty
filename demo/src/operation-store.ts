import { PilotError, type OperationHandle } from '@gotty/miden';
import { mergeOperationHandle, parseOperationHandle } from '@gotty/miden/operations';

export const operationPrefix = (id: string) => `gotty:operations/v1/${id}/`;

const proposalPrefix = (handle: OperationHandle) => operationPrefix(handle.accountId) +
  [handle.network, handle.guardianCommitment, handle.proposalId].join('/') + '/';

export const operationKey = (handle: OperationHandle) => proposalPrefix(handle) + (handle.txId ?? 'review');

export function saveOperation(handle: OperationHandle, signal: AbortSignal) {
  signal.throwIfAborted();
  try { localStorage.setItem(operationKey(handle), JSON.stringify(handle)); }
  catch { throw new PilotError('Unable to save the operation on this device. Check browser storage and try again.'); }
}

/** Reuse the pre-broadcast checkpoint even if a reload interrupted the funding view. */
export function savedExecution(reservation: OperationHandle) {
  let result = reservation;
  const proposal = proposalPrefix(reservation);
  for (const key of Object.keys(localStorage)) {
    if (!key.startsWith(proposal)) continue;
    const handle = parseOperationHandle(JSON.parse(localStorage.getItem(key)!), reservation.accountId);
    if (operationKey(handle) !== key) throw new PilotError('Invalid saved claim.');
    result = mergeOperationHandle(result, handle);
  }
  return result;
}
