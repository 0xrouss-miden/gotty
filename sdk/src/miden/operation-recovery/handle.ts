import { matchesRecordScope, type MidenNetworkName } from '../deployment.ts';
import { matchesDeployment, operationDeployment } from './deployment.ts';
import { PilotError } from '../errors.ts';
import type { IncludedReceipt, OperationHandle, Receipt } from './types.ts';

const fields = new Set([
  'version', 'network', 'genesisCommitment', 'accountId', 'guardianCommitment', 'proposalId', 'nonce', 'scanFrom',
  'approvalExpiresAt', 'txId', 'txExpiresAt',
]);
const word = (value: unknown): value is string => typeof value === 'string' && /^0x[0-9a-f]{64}$/i.test(value);
export const isBlock = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 0xffff_ffff;

export function inOperationWindow(operation: Pick<OperationHandle, 'scanFrom' | 'approvalExpiresAt' | 'txExpiresAt'>,
  block: unknown): block is number {
  const { scanFrom, approvalExpiresAt, txExpiresAt } = operation;
  return isBlock(block) && isBlock(scanFrom) && block >= scanFrom &&
    (approvalExpiresAt === undefined || (isBlock(approvalExpiresAt) && block <= approvalExpiresAt)) &&
    (txExpiresAt === undefined || (isBlock(txExpiresAt) && block <= txExpiresAt));
}

/** Match an SDK receipt to the exact pre-broadcast checkpoint, including both expiry bounds. */
export function isIncludedReceipt(operation: OperationHandle, receipt: Receipt): receipt is IncludedReceipt {
  return matchesDeployment(operation, operation.network) && matchesRecordScope(receipt, operation.network) &&
    word(operation.proposalId) && operation.proposalId === receipt.proposalId &&
    word(operation.txId) && operation.txId === receipt.txId && operation.txExpiresAt !== undefined &&
    inOperationWindow(operation, receipt.block);
}

/** Capture the validated fields once. Session reads additionally bind the handle to their Guardian. */
function snapshot(input: unknown, accountId: string, expected: MidenNetworkName, guardian?: string): OperationHandle {
  const invalid = () => new PilotError(guardian === undefined
    ? 'Choose an operation handle for this Miden account.'
    : 'This operation handle is invalid or belongs to a different account, network or Guardian.');
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid();
  if (guardian === undefined && (!/^0x[0-9a-f]{30}$/.test(accountId) || Object.keys(input).some(key => !fields.has(key)))) {
    throw invalid();
  }
  const { version, network, genesisCommitment, accountId: id, guardianCommitment, nonce, proposalId, scanFrom, approvalExpiresAt,
    txId, txExpiresAt } = input as Partial<OperationHandle>;
  if (!matchesDeployment({ version, network, genesisCommitment }, expected) || typeof id !== 'string' || id !== accountId ||
      !word(guardianCommitment) || guardianCommitment !== guardianCommitment.toLowerCase() ||
      (guardian !== undefined && guardianCommitment !== guardian) ||
      !word(proposalId) || typeof nonce !== 'number' || !Number.isSafeInteger(nonce) || nonce < 1 || !isBlock(scanFrom) ||
      (approvalExpiresAt !== undefined && (!isBlock(approvalExpiresAt) || approvalExpiresAt < scanFrom)) ||
      (txId === undefined) !== (txExpiresAt === undefined) || (txId !== undefined && !word(txId)) ||
      (txExpiresAt !== undefined && (!isBlock(txExpiresAt) || txExpiresAt < scanFrom))) throw invalid();
  return Object.freeze({
    ...operationDeployment(expected), accountId, guardianCommitment, nonce, proposalId: proposalId.toLowerCase(), scanFrom,
    ...(approvalExpiresAt !== undefined && { approvalExpiresAt }),
    ...(txId !== undefined && { txId: txId.toLowerCase(), txExpiresAt }),
  });
}

export function readOperationHandle(input: OperationHandle, accountId: string, guardian: string, network: MidenNetworkName = 'testnet'): OperationHandle {
  return snapshot(input, accountId, network, guardian.toLowerCase());
}

/** Parse a JSON checkpoint for the selected session.id. A handle alone cannot prove a payment. */
export function parseOperationHandle(value: unknown, accountId: string, network: MidenNetworkName = 'testnet'): OperationHandle {
  return snapshot(value, accountId, network);
}

/** The identity shared by the review and the later pre-broadcast checkpoint. */
export function sameReviewedOperation(a: OperationHandle, b: OperationHandle): boolean {
  return a.version === b.version && a.network === b.network && a.genesisCommitment === b.genesisCommitment && a.accountId === b.accountId &&
    a.guardianCommitment === b.guardianCommitment && a.proposalId === b.proposalId &&
    a.nonce === b.nonce && a.scanFrom === b.scanFrom && a.approvalExpiresAt === b.approvalExpiresAt;
}

/** Combine updates for one proposal without losing its transaction ID or accepting a different execution. */
export function mergeOperationHandle(previous: OperationHandle | undefined, handle: OperationHandle): OperationHandle {
  const next = parseOperationHandle(handle, handle.accountId, handle.network);
  if (previous === undefined) return next;
  const saved = parseOperationHandle(previous, previous.accountId, previous.network);
  if (!sameReviewedOperation(saved, next) || (saved.txId && next.txId &&
      (saved.txId !== next.txId || saved.txExpiresAt !== next.txExpiresAt))) {
    throw new PilotError('The operation handle conflicts with the saved proposal.');
  }
  return saved.txId ? saved : next;
}
