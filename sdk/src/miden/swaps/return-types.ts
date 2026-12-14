import type { SwapAsset } from '../types.ts';

export type SwapReturnDisclosure = Readonly<{
  action: 'swap-return';
  accountId: string;
  noteId: string;
  offeredAsset: SwapAsset;
  expectedAsset: SwapAsset;
  rpc: { url: string; receives: 'offer-id-nullifier-prefix-return-tag-and-chain-sync' };
}>;

export type SwapReturnOptions = {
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
