import type { HistoryEntry } from '@openzeppelin/guardian-client';
import type { AccountAsset, OperationHandle, Receipt, WatchOptions } from '../types.ts';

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
  recoveryIncomplete: boolean;
};

export type AccountSnapshot = Snapshot & {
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

export type WatchAccountOptions = WatchOptions<AccountSnapshot>;

type ReviewDetails =
  { kind: 'send'; recipient: string; visibility: 'public' } |
  { kind: 'send'; recipient: string; visibility: 'private'; noteId: string } |
  { kind: 'claim'; noteId: string; visibility: Visibility };
export type Review = Readonly<{
  id: string;
  operation: OperationHandle;
  amount: bigint;
  faucetId: string;
  fee: bigint;
  feeFaucetId: string;
  expiresAt: number | undefined;
} & ReviewDetails>;
