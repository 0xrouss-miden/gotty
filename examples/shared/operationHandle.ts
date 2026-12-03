import type { OperationHandle } from '@gotty/miden';

const keys = new Set(['version', 'network', 'accountId', 'guardianCommitment', 'proposalId', 'nonce', 'scanFrom', 'approvalExpiresAt', 'txId', 'txExpiresAt']);
const word = (value: unknown) => typeof value === 'string' && /^0x[0-9a-f]{64}$/.test(value);
const block = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 0xffffffff;

export function parseOperationHandle(value: unknown, accountId: string): OperationHandle {
  if (!value || typeof value !== 'object') throw new Error('Choose an operation handle for this Miden account.');
  const handle = value as Partial<OperationHandle>;
  if (Object.keys(value).some(k => !keys.has(k)) || handle.version !== 1 || handle.network !== 'testnet' ||
      handle.accountId !== accountId || !word(handle.guardianCommitment) || !word(handle.proposalId) ||
      !Number.isSafeInteger(handle.nonce) || handle.nonce! < 1 || !block(handle.scanFrom) ||
      (handle.approvalExpiresAt !== undefined && !block(handle.approvalExpiresAt)) ||
      (handle.txId === undefined) !== (handle.txExpiresAt === undefined) ||
      (handle.txId !== undefined && (!word(handle.txId) || !block(handle.txExpiresAt)))) {
    throw new Error('Choose an operation handle for this Miden account.');
  }
  return handle as OperationHandle;
}

export function mergeOperationHandle(previous: OperationHandle | undefined, handle: OperationHandle): OperationHandle {
  if (previous && (previous.proposalId !== handle.proposalId || previous.accountId !== handle.accountId || previous.guardianCommitment !== handle.guardianCommitment ||
      previous.nonce !== handle.nonce || previous.scanFrom !== handle.scanFrom || previous.approvalExpiresAt !== handle.approvalExpiresAt ||
      (previous.txId && handle.txId && (previous.txId !== handle.txId || previous.txExpiresAt !== handle.txExpiresAt)))) {
    throw new Error('The operation handle conflicts with the saved proposal.');
  }
  return previous?.txId && !handle.txId ? previous : handle;
}
