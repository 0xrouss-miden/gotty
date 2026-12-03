import { PilotError } from './errors.ts';
import { readOperationHandle } from './operations.ts';
import type { CandidateAbandonmentCheckpoint, CandidateIdentity } from './candidate-types.ts';
import type { OperationHandle } from './types.ts';

/** The signed interval is re-derived from Guardian and Miden on every read. */
export function candidateOperation(candidate: CandidateIdentity): OperationHandle {
  return {
    version: candidate.version, network: candidate.network, accountId: candidate.accountId,
    guardianCommitment: candidate.guardianCommitment, nonce: candidate.nonce, proposalId: candidate.proposalId,
    scanFrom: candidate.boundBlock, approvalExpiresAt: candidate.approvalExpiresAt,
  };
}

const word = /^0x[0-9a-f]{64}$/;
const timestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

function validTimestamp(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 40 && timestamp.test(value) && Number.isFinite(Date.parse(value));
}

/** Snapshot only portable fields before starting an authenticated request. */
export function readCandidateCheckpoint(input: CandidateAbandonmentCheckpoint, accountId: string, guardian: string): CandidateAbandonmentCheckpoint {
  const invalid = () => new PilotError('This candidate checkpoint is invalid or belongs to another account, network or Guardian.');
  if (!input || typeof input !== 'object') throw invalid();
  const { version, network, guardianCommitment, nonce, proposalId, txId, prevCommitment, newCommitment,
    boundBlock, boundBlockCommitment, approvalExpiresAt, candidateTimestamp, phase } = input;
  const identity = {
    version, network, guardianCommitment, accountId: input.accountId, nonce, proposalId, txId, prevCommitment, newCommitment,
    boundBlock, boundBlockCommitment, approvalExpiresAt, candidateTimestamp,
  };
  if (!validTimestamp(candidateTimestamp) || approvalExpiresAt <= boundBlock ||
      !Number.isSafeInteger(approvalExpiresAt) ||
      ![proposalId, txId, prevCommitment, newCommitment, boundBlockCommitment].every(value => typeof value === 'string' && word.test(value))) throw invalid();
  readOperationHandle(candidateOperation(identity), accountId, guardian);
  if (phase === 'prepared') return Object.freeze({ ...identity, phase });
  if (phase !== 'acknowledged') throw invalid();
  const { guardianState, abandonRequestedAt } = input;
  if (!['pending', 'abandoned', 'retained'].includes(guardianState) ||
      (abandonRequestedAt !== undefined && !validTimestamp(abandonRequestedAt))) throw invalid();
  return Object.freeze({ ...identity, phase, guardianState, ...(abandonRequestedAt !== undefined && { abandonRequestedAt }) });
}
