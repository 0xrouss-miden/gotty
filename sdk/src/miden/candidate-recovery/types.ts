import type { SavedNetwork } from '../deployment.ts';
import type { OperationDeployment } from '../operation-recovery/deployment.ts';

/** Identifiers shared by the reviewed Guardian candidate and its portable checkpoint. */
export type CandidateIdentity = OperationDeployment & Readonly<{
  guardianCommitment: string;
  accountId: string;
  nonce: number;
  proposalId: string;
  txId: string;
  prevCommitment: string;
  newCommitment: string;
  boundBlock: number;
  boundBlockCommitment: string;
  approvalExpiresAt: number;
  /** Guardian's timestamp for this generation of the candidate. */
  candidateTimestamp: string;
}>;

/** Issued by the current session after checking the entire signed interval. */
export type ExpiredCandidateReview = CandidateIdentity & Readonly<{
  observedTip: number;
  /** Whether Guardian could accept a successor when the single candidate was last observed. */
  acceptsSubmissions: boolean;
}>;

type CandidateLanded = Readonly<{
  status: 'landed';
  receipt: SavedNetwork & Readonly<{ proposalId: string; txId: string; block: number }>;
}>;

export type ExpiredCandidateInspection =
  | Readonly<{ status: 'eligible'; review: ExpiredCandidateReview }>
  | CandidateLanded
  | Readonly<{ status: 'notExpired'; approvalExpiresAt: number; observedTip: number }>
  | Readonly<{ status: 'abandoned' | 'replaced' | 'retained' }>
  | Readonly<{ status: 'inconclusive'; reason: string }>;

type PreparedCheckpoint = CandidateIdentity & Readonly<{ phase: 'prepared' }>;
export type AcknowledgedCheckpoint = CandidateIdentity & Readonly<{
  phase: 'acknowledged';
  guardianState: 'pending' | 'abandoned' | 'retained';
  /** The service includes the time it recorded the request while quarantine is pending. */
  abandonRequestedAt?: string;
}>;

/** JSON-safe. An imported checkpoint locates a candidate for a fresh authenticated read. */
export type CandidateAbandonmentCheckpoint = PreparedCheckpoint | AcknowledgedCheckpoint;

export type CandidateAbandonmentOptions = Readonly<{
  /** The owner accepted that a dependent operation added during quarantine can lose its base. */
  acceptDependentOperationRisk: true;
  signal?: AbortSignal;
  saveCheckpoint: (checkpoint: CandidateAbandonmentCheckpoint, signal: AbortSignal) => Promise<void>;
}>;

export type CandidateAbandonmentRequest =
  | Readonly<{ status: 'acknowledged'; checkpoint: AcknowledgedCheckpoint; persisted: boolean }>
  | Readonly<{ status: 'requestUnknown'; checkpoint: PreparedCheckpoint }>;

export type CandidateAbandonmentStatus =
  | CandidateLanded
  | Readonly<{ status: 'waiting' | 'requestUnconfirmed' | 'abandoned' | 'replaced' | 'retained' }>
  | Readonly<{ status: 'inconclusive'; reason: string }>;
