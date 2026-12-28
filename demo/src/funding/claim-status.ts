import type { MidenSession, OperationHandle, ProvingMode } from '@gotty/miden';
import { savedCandidates } from '../../../examples/shared/candidateCheckpoint.ts';

export type ClaimReader = Pick<MidenSession<ProvingMode>, 'getOperationStatus' | 'getCandidateAbandonment'>;

/** Recheck the original claim before showing a new review and again before releasing its reservation. */
export async function checkClaim(wallet: ClaimReader, sender: string, operation: OperationHandle, signal: AbortSignal) {
  signal.throwIfAborted();
  const result = await wallet.getOperationStatus(operation);
  signal.throwIfAborted();
  if (result.status === 'expired' || result.status === 'replaced') return { status: 'reviewable', reason: result.status } as const;
  if (result.status !== 'unknown' || operation.txId) return result;

  // Proving can fail before the SDK saves a transaction ID. An owner
  // request can still identify the exact candidate. Checking its status
  // leaves other reviews intact, unlike starting a new inspection.
  const records = await savedCandidates(sender, operation.accountId).catch(() => []);
  signal.throwIfAborted();
  const matches = records.filter(({ checkpoint: c }) => c?.version === operation.version && c.network === operation.network &&
    c.accountId === operation.accountId && c.guardianCommitment === operation.guardianCommitment &&
    c.nonce === operation.nonce && c.proposalId === operation.proposalId &&
    c.boundBlock === operation.scanFrom && c.approvalExpiresAt === operation.approvalExpiresAt);
  if (matches.length !== 1) return result;
  const current = await wallet.getCandidateAbandonment(matches[0].checkpoint, { signal }).catch(() => undefined);
  signal.throwIfAborted();
  return current?.status === 'abandoned' ? { status: 'reviewable', reason: 'abandoned' } as const : result;
}
