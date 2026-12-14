import type { OperationHandle } from '../types.ts';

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
