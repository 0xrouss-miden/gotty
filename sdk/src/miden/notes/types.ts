import type { SavedNetwork } from '../deployment.ts';
import type { FungibleAmount, NonFungibleAsset } from '../account/types.ts';
import type { OperationHandle } from '../operation-recovery/types.ts';
import type { ProverDisclosure, ProvingMode } from '../proving/policy.ts';

export type PrivateNoteFile = SavedNetwork & Readonly<{
  proposalId: string;
  noteId: string;
  senderId: string;
  recipientId: string;
  faucetId: string;
  amount: bigint;
  bytes: Uint8Array;
}>;
export type SavePrivateNoteFile = (file: PrivateNoteFile, signal: AbortSignal) => Promise<void>;
export type PrivateFungibleNoteFile = Omit<PrivateNoteFile, 'amount' | 'faucetId'> & Readonly<{
  assets: readonly FungibleAmount[];
}>;
export type PrivateNonFungibleNoteFile = Omit<PrivateFungibleNoteFile, 'assets'> & Readonly<{ asset: NonFungibleAsset }>;
export type PrivateNoteImport = Readonly<{ noteId: string; status: 'awaiting-inclusion' | 'imported' | 'consumed' }>;

export type PrivateNoteDisclosure<Mode extends ProvingMode = 'remote'> = SavedNetwork & Readonly<{
  action: 'send' | 'claim';
  accountId: string;
  recipientId: string;
  faucetId: string;
  amount: bigint;
  noteId?: string;
  guardian: { url: string; receives: 'payment-details-and-salt' | 'full-input-note' };
  prover: ProverDisclosure<Mode>;
  rpc: { url: string; receives: 'sync-queries-and-proven-transaction'; noteLookup: 'output-note-id' | 'input-note-id-if-needed' };
  validators: { receives: 'transaction-inputs' };
}>;
export type ConfirmPrivateDisclosure<Mode extends ProvingMode = 'remote'> = (disclosure: PrivateNoteDisclosure<Mode>, signal: AbortSignal) => boolean | Promise<boolean>;

export type PrivateClaimDisclosure<Mode extends ProvingMode = 'remote'> = Omit<PrivateNoteDisclosure<Mode>, 'action' | 'noteId' | 'guardian' | 'rpc'> & Readonly<{
  action: 'claim';
  noteId: string;
  guardian: { url: string; receives: 'full-input-note' };
  rpc: { url: string; receives: 'sync-queries-and-proven-transaction'; noteLookup: 'input-note-id' };
}>;
export type PrivateClaimOptions<Mode extends ProvingMode = 'remote'> = {
  noteId: string;
  noteBytes: Uint8Array;
  faucetId: string;
  amount: bigint;
  confirmDisclosure: (details: PrivateClaimDisclosure<Mode>, signal: AbortSignal) => boolean | Promise<boolean>;
  signal?: AbortSignal;
  /** Only request true when recovering an earlier matching approval for this exact input. */
  reusePendingProposal?: boolean;
};
export type PrivateClaimReview = Readonly<{
  kind: 'claim';
  visibility: 'private';
  id: string;
  operation: OperationHandle;
  noteId: string;
  senderId: string;
  recipientId: string;
  faucetId: string;
  amount: bigint;
  fee: bigint;
  feeFaucetId: string;
  expiresAt: number | undefined;
}>;

export type PrivateFungibleClaimDisclosure<Mode extends ProvingMode = 'remote'> = Omit<PrivateClaimDisclosure<Mode>, 'faucetId' | 'amount'> & Readonly<{
  assets: readonly FungibleAmount[];
}>;
export type PrivateFungibleClaimOptions<Mode extends ProvingMode = 'remote'> = Omit<PrivateClaimOptions<Mode>, 'amount' | 'faucetId' | 'confirmDisclosure'> & {
  /** One to sixteen distinct issuers. Every asset in the original P2ID must match. */
  expectedAssets: readonly FungibleAmount[];
  confirmDisclosure: (details: PrivateFungibleClaimDisclosure<Mode>, signal: AbortSignal) => boolean | Promise<boolean>;
};
export type PrivateFungibleClaimReview = Omit<PrivateClaimReview, 'faucetId' | 'amount'> & Readonly<{
  /** Gross credits in note order. The network fee is charged once in feeFaucetId. */
  assets: readonly FungibleAmount[];
}>;

export type PrivateNonFungibleClaimDisclosure<Mode extends ProvingMode = 'remote'> = Omit<PrivateClaimDisclosure<Mode>, 'faucetId' | 'amount'> & Readonly<{
  asset: NonFungibleAsset;
}>;
export type PrivateNonFungibleClaimOptions<Mode extends ProvingMode = 'remote'> = Omit<PrivateClaimOptions<Mode>, 'amount' | 'faucetId' | 'confirmDisclosure'> & {
  /** Expect exactly this piece in a standard private P2ID from an issuer without transfer callbacks. */
  expectedAsset: NonFungibleAsset;
  confirmDisclosure: (details: PrivateNonFungibleClaimDisclosure<Mode>, signal: AbortSignal) => boolean | Promise<boolean>;
};
export type PrivateNonFungibleClaimReview = Omit<PrivateClaimReview, 'faucetId' | 'amount'> & Readonly<{
  asset: NonFungibleAsset;
}>;
