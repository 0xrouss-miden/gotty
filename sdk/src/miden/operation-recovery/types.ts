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
export type PrivateSendReceipt = Readonly<{ txId: string; block: number; noteId: string }>;
/** Serialized Miden Note for the user's public P2ID. The kernel fee is excluded. */
export type PublicPaymentOutput = Readonly<{ txId: string; block: number; noteId: string; bytes: Uint8Array }>;

export type OperationStatus =
  | { status: 'confirmed'; receipt: Receipt }
  | { status: 'pending' | 'unknown' | 'replaced' | 'expired' };
/** Awaited while the session is reserved. Save through host storage and query the session after the operation settles. */
export type OperationUpdate = (handle: OperationHandle, signal: AbortSignal) => void | Promise<void>;
