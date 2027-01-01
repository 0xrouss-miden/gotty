import type { FungibleAmount, NonFungibleAsset } from '../account/types.ts';
import type {
  PrivateFungibleClaimReview, PrivateFungibleNoteFile, PrivateNonFungibleNoteFile, PrivateNoteDisclosure,
} from '../notes/types.ts';
import type { OperationHandle } from '../operation-recovery/types.ts';
import type { ProvingMode } from '../proving/policy.ts';

type ReviewDetails =
  { kind: 'send'; recipient: string; visibility: 'public' } |
  { kind: 'send'; recipient: string; visibility: 'private'; noteId: string } |
  { kind: 'claim'; noteId: string; visibility: 'public' | 'private' };
export type Review = Readonly<{
  id: string;
  operation: OperationHandle;
  amount: bigint;
  faucetId: string;
  fee: bigint;
  feeFaucetId: string;
  expiresAt: number | undefined;
} & ReviewDetails>;

/** One recipient and one standard private P2ID, with each amount in the issuer's base units. */
export type PrivateFungibleSendDisclosure<Mode extends ProvingMode = 'remote'> = Pick<PrivateNoteDisclosure<Mode>, 'network' | 'genesisCommitment' | 'accountId' | 'recipientId' | 'prover' | 'validators'> & Readonly<{
  action: 'send';
  assets: readonly FungibleAmount[];
  guardian: { url: string; receives: 'full-private-note-and-signed-summary' };
  rpc: { url: string; receives: 'sync-queries-and-proven-transaction' };
}>;
export type PrivateFungibleSendOptions<Mode extends ProvingMode = 'remote'> = {
  to: string;
  assets: readonly FungibleAmount[];
  confirmDisclosure: (details: PrivateFungibleSendDisclosure<Mode>, signal: AbortSignal) => boolean | Promise<boolean>;
  /** Optional copy, awaited before the wallet signs. Without it the file comes only from Guardian, through getPrivateNoteFile. */
  saveNoteFile?: (file: PrivateFungibleNoteFile, signal: AbortSignal) => Promise<void>;
  signal?: AbortSignal;
};
export type PrivateFungibleSendReview = Omit<PrivateFungibleClaimReview, 'kind' | 'assets' | 'expiresAt'> & Readonly<{
  kind: 'send';
  /** Gross debits in note order. The sender also pays the quoted fee in feeFaucetId. */
  assets: readonly FungibleAmount[];
  expiresAt: number;
}>;
export type RestoreSignedPrivateFungibleSendOptions<Mode extends ProvingMode = 'remote'> = {
  operation: OperationHandle;
  file: PrivateFungibleNoteFile;
  confirmDisclosure: PrivateFungibleSendOptions<Mode>['confirmDisclosure'];
  signal?: AbortSignal;
};

/** The exact piece leaving the connected account and the services involved in funding its note. */
export type PrivateNonFungibleSendDisclosure<Mode extends ProvingMode = 'remote'> = Omit<PrivateFungibleSendDisclosure<Mode>, 'assets'> & Readonly<{ asset: NonFungibleAsset }>;
export type PrivateNonFungibleSendOptions<Mode extends ProvingMode = 'remote'> = Pick<PrivateFungibleSendOptions<Mode>, 'to' | 'signal'> & {
  /** Match this issuer, vault key and value in the current sender vault. */
  asset: NonFungibleAsset;
  confirmDisclosure: (details: PrivateNonFungibleSendDisclosure<Mode>, signal: AbortSignal) => boolean | Promise<boolean>;
  /** Optional copy, awaited before the wallet signs. Without it the file comes only from Guardian, through getPrivateNoteFile. */
  saveNoteFile?: (file: PrivateNonFungibleNoteFile, signal: AbortSignal) => Promise<void>;
};
export type PrivateNonFungibleSendReview = Omit<PrivateFungibleSendReview, 'assets'> & Readonly<{ asset: NonFungibleAsset }>;
export type RestoreSignedPrivateNonFungibleSendOptions<Mode extends ProvingMode = 'remote'> = Pick<RestoreSignedPrivateFungibleSendOptions<Mode>, 'operation' | 'signal'> & {
  file: PrivateNonFungibleNoteFile;
  confirmDisclosure: PrivateNonFungibleSendOptions<Mode>['confirmDisclosure'];
};

/** Fund a public USDCx note. At the absolute reference block, the sender can also consume it. */
export type RecallableSendOptions = Readonly<{
  to: string;
  amount: bigint;
  reclaimAtBlock: number;
  signal?: AbortSignal;
}>;

/** Reopen the exact public note funded by this Miden account, including from another device. */
export type RecallOptions = Readonly<{
  operation: OperationHandle;
  noteId: string;
  signal?: AbortSignal;
}>;

type RecallablePaymentReview = Readonly<{
  id: string;
  operation: OperationHandle;
  noteId: string;
  visibility: 'public';
  senderId: string;
  recipientId: string;
  reclaimAtBlock: number;
  amount: bigint;
  faucetId: string;
  fee: bigint;
  feeFaucetId: string;
  expiresAt: number;
}>;

export type RecallableSendReview = RecallablePaymentReview & Readonly<{ kind: 'send'; recipient: string }>;
export type RecallReview = RecallablePaymentReview & Readonly<{
  kind: 'recall';
  funding: Readonly<{ txId: string; block: number }>;
}>;
