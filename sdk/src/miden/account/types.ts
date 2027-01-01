import type { SavedNetwork } from '../deployment.ts';
import type { HistoryEntry } from '@openzeppelin/guardian-client';
import type { Receipt } from '../operation-recovery/types.ts';

export type AccountAsset =
  | { kind: 'fungible'; issuerId: string; amount: bigint }
  | { kind: 'nonFungible'; issuerId: string; vaultKey: string; value: string };

/** One non-fungible asset, identified by its issuer and complete key and value words. */
export type NonFungibleAsset = Readonly<Omit<Extract<AccountAsset, { kind: 'nonFungible' }>, 'kind'>>;

/** One fungible issuer and its gross amount in integer base units. */
export type FungibleAmount = Readonly<{ faucetId: string; amount: bigint }>;

export interface AccountSelection {
  /** Previously chosen Miden account ID, as returned by the session. */
  accountId?: string;
  selectAccount?: (accountIds: readonly string[], signal: AbortSignal) => string | Promise<string>;
}

/** Observer only. Exceptions or rejected promises cannot cancel a transaction. */
export type Progress = (stage: 'guardian' | 'recovery' | 'signing' | 'proving' | 'submitting' | 'confirming') => void;

type Visibility = 'public' | 'private';
export type NoteToClaim = { id: string; sender: string; amount: bigint; visibility: Visibility };
export type FungibleNoteToClaim = NoteToClaim & { faucetId: string };
export type NoteFaucets = 'all' | readonly string[];

export type Snapshot = {
  balance: bigint;
  notes: NoteToClaim[];
  history: HistoryEntry[];
  pending: boolean;
  retryProof: boolean;
  /** One explicit resend is available on this session for the exact transaction shown. */
  retrySubmission?: Readonly<{ txId: string; txExpiresAt: number }>;
  receipt?: Receipt;
  expired: boolean;
  /** The session is still finding or adding public payments that arrived before it opened. */
  recoveryIncomplete: boolean;
};

export type AccountSnapshot = Snapshot & SavedNetwork & {
  /** Reason earlier payments could not all be restored. A later refresh retries the unfinished work. */
  recoveryError?: 'missing_notes' | 'search_failed' | 'import_failed';
  /** History could not be fetched for this snapshot. An empty history here says nothing about past payments. */
  historyUnavailable?: true;
  /** Unix seconds of the current Guardian grant's expiry, when known. Guardian can stop accepting it earlier. */
  guardianSessionExpiresAt?: number;
  /** Single-fungible notes matching this session’s explicit noteFaucets selection. */
  fungibleNotes?: FungibleNoteToClaim[];
  /** Block height returned by this Miden chain and note sync. */
  syncHeight: number;
  account: {
    id: string;
    address: string;
    nonce: bigint;
    commitment: string;
    assets: AccountAsset[];
  };
  /** State recorded as canonical by Guardian at the time of this read. */
  guardian: { nonce: number; commitment: string };
};

export interface WatchOptions<T> {
  onSnapshot: (snapshot: T) => void;
  onError?: (error: unknown) => void;
  intervalMs?: number;
  signal?: AbortSignal;
}

export type WatchAccountOptions = WatchOptions<AccountSnapshot>;
