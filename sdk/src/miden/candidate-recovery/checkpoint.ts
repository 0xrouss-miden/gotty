import { candidateTimeAtOrAfter, guardianTime } from './guardian-time.ts';
import { PilotError } from '../errors.ts';
import { readOperationHandle } from '../operation-recovery/handle.ts';
import type { CandidateAbandonmentCheckpoint, CandidateIdentity, ExpiredCandidateReview } from './types.ts';
import type { OperationHandle } from '../operation-recovery/types.ts';

/** The signed interval is re-derived from Guardian and Miden on every read. */
export function candidateOperation(candidate: CandidateIdentity): OperationHandle {
  return {
    version: candidate.version, network: candidate.network, accountId: candidate.accountId,
    guardianCommitment: candidate.guardianCommitment, nonce: candidate.nonce, proposalId: candidate.proposalId,
    scanFrom: candidate.boundBlock, approvalExpiresAt: candidate.approvalExpiresAt,
  };
}

export function preparedCheckpoint(review: ExpiredCandidateReview) {
  const { version, network, guardianCommitment, accountId, nonce, proposalId, txId, prevCommitment, newCommitment,
    boundBlock, boundBlockCommitment, approvalExpiresAt, candidateTimestamp } = review;
  return Object.freeze({ version, network, guardianCommitment, accountId, nonce, proposalId, txId, prevCommitment,
    newCommitment, boundBlock, boundBlockCommitment, approvalExpiresAt, candidateTimestamp, phase: 'prepared' } as const);
}

const word = /^0x[0-9a-f]{64}$/;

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
  if (guardianTime(candidateTimestamp) === null || approvalExpiresAt <= boundBlock ||
      !Number.isSafeInteger(approvalExpiresAt) ||
      ![proposalId, txId, prevCommitment, newCommitment, boundBlockCommitment].every(value => typeof value === 'string' && word.test(value))) throw invalid();
  readOperationHandle(candidateOperation(identity), accountId, guardian);
  if (phase === 'prepared') return Object.freeze({ ...identity, phase });
  if (phase !== 'acknowledged') throw invalid();
  const { guardianState, abandonRequestedAt } = input;
  if (!['pending', 'abandoned', 'retained'].includes(guardianState) ||
      ((guardianState === 'pending' || abandonRequestedAt !== undefined) && !candidateTimeAtOrAfter(abandonRequestedAt, candidateTimestamp))) throw invalid();
  return Object.freeze({ ...identity, phase, guardianState, ...(abandonRequestedAt !== undefined && { abandonRequestedAt }) });
}
