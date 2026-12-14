import type { PrivateFungibleNoteFile, PrivateNonFungibleNoteFile, PrivateNoteFile } from '../notes/types.ts';
import type { OperationHandle } from './types.ts';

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
