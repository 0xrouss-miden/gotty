import type { MidenSession } from './index.ts';
import { createReadDeadline, whileActive } from './lifetime.ts';
import { PilotError } from './miden/errors.ts';
import { isBlock, parseOperationHandle } from './miden/operation-recovery/handle.ts';
import type { OperationHandle, Receipt } from './miden/operation-recovery/types.ts';

export { mergeOperationHandle, parseOperationHandle } from './miden/operation-recovery/handle.ts';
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
  const lastBlock = Math.min(operation.txExpiresAt, operation.approvalExpiresAt ?? operation.txExpiresAt);
  for (const ms of [intervalMs, timeoutMs]) {
    if (!Number.isSafeInteger(ms) || ms < 1 || ms > 2_147_483_647) throw new RangeError('Use a positive timer interval up to 2147483647 ms.');
  }
  const deadline = createReadDeadline(timeoutMs, new DOMException('Inclusion is still unverified. Check the same operation again.', 'TimeoutError'));
  const signal = AbortSignal.any(caller ? [session.signal, caller, deadline.signal] : [session.signal, deadline.signal]);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    for (;;) {
      deadline.check();
      const result = await whileActive(signal, () => session.getOperationStatus(operation));
      deadline.check();
      signal.throwIfAborted();
      if (result.status === 'expired' || result.status === 'replaced') return { status: result.status };
      if (result.status === 'confirmed') {
        const { proposalId, txId, block } = result.receipt;
        if (proposalId === operation.proposalId && txId === operation.txId && isBlock(block) &&
            block >= operation.scanFrom && block <= lastBlock) {
          return { status: 'included', receipt: { proposalId, txId, block } };
        }
      }
      await whileActive(signal, () => new Promise<void>(resolve => { timer = setTimeout(resolve, intervalMs); }));
    }
  } finally {
    clearTimeout(timer);
    deadline.clear();
  }
}
