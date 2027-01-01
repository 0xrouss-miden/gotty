import type { SavedNetwork } from '../deployment.ts';
import type { FungibleAmount } from '../account/types.ts';
import type { PrivateNoteDisclosure } from '../notes/types.ts';
import type { OperationHandle } from '../operation-recovery/types.ts';
import type { ProvingMode } from '../proving/policy.ts';

export type SwapAsset = FungibleAmount;
export type SwapOfferDisclosure<Mode extends ProvingMode = 'remote'> = Readonly<{
  action: 'swap-offer';
  accountId: string;
  offer: SwapAsset;
  request: SwapAsset;
  guardian: { url: string; receives: 'full-private-offer-and-signed-summary' };
  rpc: { url: string; receives: 'sync-queries-and-proven-transaction' };
}> & Pick<PrivateNoteDisclosure<Mode>, 'network' | 'genesisCommitment' | 'prover' | 'validators'>;

/** Save both files before signing. Share the offer with the taker once creation is confirmed. */
export type SwapOfferFiles = SavedNetwork & Readonly<{
  makerId: string;
  proposalId: string;
  noteId: string;
  offer: SwapAsset;
  request: SwapAsset;
  offerFile: Uint8Array;
  /** An expected P2ID whose final note ID depends on the taker who fills the offer. */
  returnFile: Uint8Array;
}>;

export type SwapOfferOptions<Mode extends ProvingMode = 'remote'> = {
  signal?: AbortSignal;
  offer: SwapAsset;
  request: SwapAsset;
  confirmDisclosure: (details: SwapOfferDisclosure<Mode>, signal: AbortSignal) => boolean | Promise<boolean>;
  saveOfferFiles: (files: SwapOfferFiles, signal: AbortSignal) => Promise<void>;
};

export type SwapOfferReview = Readonly<{
  kind: 'swap-offer';
  id: string;
  operation: OperationHandle;
  makerId: string;
  noteId: string;
  offer: SwapAsset;
  request: SwapAsset;
  fee: bigint;
  feeFaucetId: string;
  /** Expiration block for the creation approval. A funded standard SWAP has no expiry. */
  expiresAt: number;
}>;

export type RestoreSwapOfferOptions<Mode extends ProvingMode = 'remote'> = {
  signal?: AbortSignal;
  operation: OperationHandle;
  files: SwapOfferFiles;
  confirmDisclosure: SwapOfferOptions<Mode>['confirmDisclosure'];
};

export type SwapFillDisclosure<Mode extends ProvingMode = 'remote'> = Readonly<{
  action: 'swap-fill';
  accountId: string;
  noteId: string;
  pay: SwapAsset;
  receive: SwapAsset;
  guardian: { url: string; receives: 'full-input-note' };
  rpc: { url: string; receives: 'sync-queries-and-proven-transaction'; noteLookup: 'input-note-id' };
}> & Pick<PrivateNoteDisclosure<Mode>, 'network' | 'genesisCommitment' | 'prover' | 'validators'>;
export type SwapFillOptions<Mode extends ProvingMode = 'remote'> = {
  /** The original offer ID supplied by the maker or the host's order. */
  noteId: string;
  noteBytes: Uint8Array;
  confirmDisclosure: (details: SwapFillDisclosure<Mode>, signal: AbortSignal) => boolean | Promise<boolean>;
  /** End this preparation and its review when the host withdraws the order's permission. */
  signal?: AbortSignal;
  /** Set to false for a new order. By default an existing matching proposal can be recovered. */
  reusePendingProposal?: boolean;
};

export type SwapFillReview = Readonly<{
  kind: 'swap-fill';
  id: string;
  operation: OperationHandle;
  noteId: string;
  makerId: string;
  pay: SwapAsset;
  receive: SwapAsset;
  paybackNoteId: string;
  paybackVisibility: 'private';
  fee: bigint;
  feeFaucetId: string;
  expiresAt: number;
}>;

export type SwapReturnDisclosure = SavedNetwork & Readonly<{
  action: 'swap-return';
  accountId: string;
  noteId: string;
  offeredAsset: SwapAsset;
  expectedAsset: SwapAsset;
  rpc: { url: string; receives: 'offer-id-nullifier-prefix-return-tag-and-chain-sync' };
}>;

export type SwapReturnOptions = SavedNetwork & {
  signal?: AbortSignal;
  /** The original SWAP offer ID and the two files saved before its creation was authorized. */
  noteId: string;
  offerFile: Uint8Array;
  returnFile: Uint8Array;
  confirmDisclosure: (details: SwapReturnDisclosure, signal: AbortSignal) => boolean | Promise<boolean>;
};

export type SwapReturnImport =
  | { status: 'awaiting-offer' | 'awaiting-fill' }
  | { status: 'unresolved'; block: number }
  | { status: 'imported' | 'consumed'; noteId: string; block: number };
