import type { PrivateFungibleNoteFile, PrivateNonFungibleNoteFile, PrivateNoteFile } from '../notes/types.ts';
import type { OperationHandle } from './types.ts';

export type { PrivateSendReceipt, PublicPaymentOutput } from './types.ts';

export type PrivateSendReceiptOptions = Readonly<{ operation: OperationHandle; file: PrivateNoteFile | PrivateFungibleNoteFile | PrivateNonFungibleNoteFile; signal?: AbortSignal }>;

export type PublicPaymentOutputOptions = Readonly<{
  operation: OperationHandle;
  txId: string;
  recipientId: string;
  faucetId: string;
  amount: bigint;
  signal?: AbortSignal;
}>;
