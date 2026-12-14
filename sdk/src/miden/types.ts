import type { ProverDisclosure, ProvingMode } from './proving/policy.ts';

export type AccountAsset =
  | { kind: 'fungible'; issuerId: string; amount: bigint }
  | { kind: 'nonFungible'; issuerId: string; vaultKey: string; value: string };

/** One non-fungible asset, identified by its issuer and complete key and value words. */
export type NonFungibleAsset = Readonly<Omit<Extract<AccountAsset, { kind: 'nonFungible' }>, 'kind'>>;

/** JSON-safe identity of a reviewed operation. Contains no note, amount, signature or proof. */
export type OperationHandle = Readonly<{
  version: 1;
  network: 'testnet';
  guardianCommitment: string;
  accountId: string;
  proposalId: string;
  nonce: number;
  scanFrom: number;
  approvalExpiresAt?: number;
  txId?: string;
  txExpiresAt?: number;
}>;

export type Receipt = { proposalId: string; txId?: string; block?: number };
export type OperationStatus =
  | { status: 'confirmed'; receipt: Receipt }
  | { status: 'pending' | 'unknown' | 'replaced' | 'expired' };
/** Awaited while the session is reserved. Save through host storage and query the session after the operation settles. */
export type OperationUpdate = (handle: OperationHandle, signal: AbortSignal) => void | Promise<void>;

export type PrivateNoteDisclosure<Mode extends ProvingMode = 'remote'> = Readonly<{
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

/** One fungible issuer and its gross amount in integer base units. */
export type FungibleAmount = Readonly<{ faucetId: string; amount: bigint }>;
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

/** One recipient and one standard private P2ID, with each amount in the issuer's base units. */
export type PrivateFungibleSendDisclosure<Mode extends ProvingMode = 'remote'> = Pick<PrivateNoteDisclosure<Mode>, 'accountId' | 'recipientId' | 'prover' | 'validators'> & Readonly<{
  action: 'send';
  assets: readonly FungibleAmount[];
  guardian: { url: string; receives: 'full-private-note-and-signed-summary' };
  rpc: { url: string; receives: 'sync-queries-and-proven-transaction' };
}>;

export type PrivateFungibleNoteFile = Omit<PrivateNoteFile, 'amount' | 'faucetId'> & Readonly<{
  assets: readonly FungibleAmount[];
}>;
export type PrivateFungibleSendOptions<Mode extends ProvingMode = 'remote'> = {
  to: string;
  assets: readonly FungibleAmount[];
  confirmDisclosure: (details: PrivateFungibleSendDisclosure<Mode>, signal: AbortSignal) => boolean | Promise<boolean>;
  /** Persist the original private note before the wallet is asked to approve funding it. */
  saveNoteFile: (file: PrivateFungibleNoteFile, signal: AbortSignal) => Promise<void>;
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
export type PrivateNonFungibleNoteFile = Omit<PrivateFungibleNoteFile, 'assets'> & Readonly<{ asset: NonFungibleAsset }>;
export type PrivateNonFungibleSendOptions<Mode extends ProvingMode = 'remote'> = Pick<PrivateFungibleSendOptions<Mode>, 'to' | 'signal'> & {
  /** Match this issuer, vault key and value in the current sender vault. */
  asset: NonFungibleAsset;
  confirmDisclosure: (details: PrivateNonFungibleSendDisclosure<Mode>, signal: AbortSignal) => boolean | Promise<boolean>;
  /** Persist the original file before approving the transfer. */
  saveNoteFile: (file: PrivateNonFungibleNoteFile, signal: AbortSignal) => Promise<void>;
};
export type PrivateNonFungibleSendReview = Omit<PrivateFungibleSendReview, 'assets'> & Readonly<{ asset: NonFungibleAsset }>;
export type RestoreSignedPrivateNonFungibleSendOptions<Mode extends ProvingMode = 'remote'> = Pick<RestoreSignedPrivateFungibleSendOptions<Mode>, 'operation' | 'signal'> & {
  file: PrivateNonFungibleNoteFile;
  confirmDisclosure: PrivateNonFungibleSendOptions<Mode>['confirmDisclosure'];
};

export type SwapAsset = FungibleAmount;
export type SwapOfferDisclosure<Mode extends ProvingMode = 'remote'> = Readonly<{
  action: 'swap-offer';
  accountId: string;
  offer: SwapAsset;
  request: SwapAsset;
  guardian: { url: string; receives: 'full-private-offer-and-signed-summary' };
  rpc: { url: string; receives: 'sync-queries-and-proven-transaction' };
}> & Pick<PrivateNoteDisclosure<Mode>, 'prover' | 'validators'>;

/** Save both files before signing. Share the offer with the taker once creation is confirmed. */
export type SwapOfferFiles = Readonly<{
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
}> & Pick<PrivateNoteDisclosure<Mode>, 'prover' | 'validators'>;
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

export type PrivateNoteFile = Readonly<{
  proposalId: string;
  noteId: string;
  senderId: string;
  recipientId: string;
  faucetId: string;
  amount: bigint;
  bytes: Uint8Array;
}>;
export type SavePrivateNoteFile = (file: PrivateNoteFile, signal: AbortSignal) => Promise<void>;
export type PrivateSendReceiptOptions = Readonly<{ operation: OperationHandle; file: PrivateNoteFile | PrivateFungibleNoteFile | PrivateNonFungibleNoteFile; signal?: AbortSignal }>;
export type PrivateSendReceipt = Readonly<{ txId: string; block: number; noteId: string }>;
export type PublicPaymentOutputOptions = Readonly<{
  operation: OperationHandle;
  txId: string;
  recipientId: string;
  faucetId: string;
  amount: bigint;
  signal?: AbortSignal;
}>;
/** Serialized Miden Note for the user's public P2ID. The kernel fee is excluded. */
export type PublicPaymentOutput = Readonly<{ txId: string; block: number; noteId: string; bytes: Uint8Array }>;
export type PrivateNoteImport = Readonly<{ noteId: string; status: 'awaiting-inclusion' | 'imported' | 'consumed' }>;

export interface WatchOptions<T> {
  onSnapshot: (snapshot: T) => void;
  onError?: (error: unknown) => void;
  intervalMs?: number;
  signal?: AbortSignal;
}
