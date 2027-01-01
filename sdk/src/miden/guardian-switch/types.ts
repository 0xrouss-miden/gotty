import type { MidenNetwork, MidenNetworkName } from '../network.ts';
import type { ProverDisclosure, ProvingMode } from '../proving/policy.ts';

export type GuardianIdentity = Readonly<{ guardianUrl: string; guardianCommitment: string }>;

type Identity = Readonly<{
  accountId: string;
  network: MidenNetworkName;
  genesisCommitment: string;
  previous: GuardianIdentity;
  target: GuardianIdentity;
  noteCount: number;
}>;

export type GuardianSwitchReview<Mode extends ProvingMode = 'remote'> = Identity & Readonly<{
  proposalId: string;
  nonce: number;
  fee: bigint;
  feeFaucetId: string;
  feeDecimals: number;
  rpcUrl: string;
  approvalExpiresAt: number;
  prover: Readonly<ProverDisclosure<Mode>>;
  /** Pending proposals must be resolved. History and sent files remain with the old operator. */
  migratesHistory: false;
  /** Resolve recallable payments first. Recall needs the original Guardian's funding history. */
  canRecallPreviousPayments: false;
}>;

export type GuardianSwitchCheckpoint = Readonly<{
  /** Contains private account state and unspent notes. Protect this as sensitive wallet data. */
  bytes: Uint8Array;
  proposalId: string;
}> & (Readonly<{ phase: 'before-signing' }> | Readonly<{ phase: 'before-submission'; txId: string }>);

export type GuardianSwitchOptions<Mode extends ProvingMode = 'remote'> = {
  target: GuardianIdentity;
  signal?: AbortSignal;
  confirmSwitch(review: GuardianSwitchReview<Mode>, signal: AbortSignal): boolean | Promise<boolean>;
  /** Persist privately, then return the bytes read back from durable storage. Both writes precede their action. */
  saveCheckpoint(checkpoint: GuardianSwitchCheckpoint, signal: AbortSignal): Promise<Uint8Array>;
};

export type GuardianSwitchSubmission = Readonly<{
  /** The session has ended. Its local store could not be fully removed. Do not resubmit. */
  cleanupFailed?: true;
  status: 'submitted' | 'unknown';
  txId: string;
  txExpiresAt: number;
}>;

export type GuardianSwitchInspection = {
  /** The selected deployment with the NEW Guardian explicitly pinned. */
  network: MidenNetwork;
  /** Exact private bytes read back from the before-submission checkpoint. */
  checkpoint: Uint8Array;
  signal?: AbortSignal;
};

export type GuardianSwitchStatus = Readonly<{ txId: string; accountId: string }> & (
  | Readonly<{ status: 'included'; block: number }>
  | Readonly<{ status: 'pending' | 'expired' | 'superseded' }>
);

export type GuardianRegistration = Identity & Readonly<{
  txId: string;
  block: number;
  receives: 'private-account-state-and-owner-commitment';
}>;

/** Supply the saved bytes on fresh devices too. Neither operator holds the backup's note files. */
export type GuardianSwitchRecovery = { checkpoint: Uint8Array } & (
  | {
    restore?: 'target';
    /** Required before first registration. Opening a registered account never repeats this write. */
    confirmRegistration(disclosure: GuardianRegistration, signal: AbortSignal): boolean | Promise<boolean>;
  }
  | {
    /** Restore the original account's notes before submission or after a proven expiry. Never register or sign. */
    restore: 'previous';
    confirmRegistration?: never;
  }
);
