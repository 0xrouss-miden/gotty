import type { MidenSession } from './index.ts';
import { pollUntil, sessionSignal } from './lifetime.ts';
import { AccountConflictError, PilotError } from './miden/errors.ts';
import { isIncludedReceipt, parseOperationHandle } from './miden/operation-recovery/handle.ts';
import type { OperationHandle, Receipt } from './miden/operation-recovery/types.ts';

export { isIncludedReceipt, mergeOperationHandle, parseOperationHandle } from './miden/operation-recovery/handle.ts';
export type { OperationHandle, OperationStatus, OperationUpdate, Receipt } from './miden/operation-recovery/types.ts';

export type InclusionResult =
  | { status: 'included'; receipt: Required<Receipt> }
  | { status: 'expired' | 'replaced' };

export interface WaitForInclusionOptions {
  signal?: AbortSignal;
  /** Milliseconds between completed reads. Defaults to 3 seconds. */
  intervalMs?: number;
  /** Total time budget, including pending reads. Defaults to 90 seconds. */
  timeoutMs?: number;
}

/**
 * Wait for the original transaction and block using the handle saved before broadcast.
 * This only reads status. A TimeoutError leaves the outcome unresolved.
 */
export async function waitForInclusion(
  session: Pick<MidenSession, 'id' | 'signal' | 'getOperationStatus'>, handle: OperationHandle,
  { signal: caller, intervalMs = 3_000, timeoutMs = 90_000 }: WaitForInclusionOptions = {},
): Promise<InclusionResult> {
  session.signal.throwIfAborted();
  caller?.throwIfAborted();
  const operation = parseOperationHandle(handle, session.id);
  if (!operation.txId || operation.txExpiresAt === undefined) {
    throw new PilotError('Use the operation saved before broadcast, including its transaction ID and expiry.');
  }
  return pollUntil<InclusionResult>(async () => {
    let result;
    try { result = await session.getOperationStatus(operation); }
    catch (error) {
      if (error instanceof AccountConflictError && error.code === 'account_busy') return;
      throw error;
    }
    if (result.status === 'expired' || result.status === 'replaced') return { status: result.status };
    if (result.status !== 'confirmed' || !isIncludedReceipt(operation, result.receipt)) return;
    const { proposalId, txId, block } = result.receipt;
    return { status: 'included', receipt: { proposalId, txId, block } };
  }, sessionSignal(session.signal, caller), intervalMs, timeoutMs);
}
