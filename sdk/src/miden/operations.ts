import { AccountId, TransactionSummary, type RpcClient } from '@miden-sdk/miden-sdk';
import { GuardianHttpError, type DeltaObject, type DeltaStatus, type GuardianHttpClient } from '@openzeppelin/guardian-client';
import { PilotError } from './errors.ts';
import { transactionIdFromDelta } from './transaction-id.ts';

import type { OperationHandle, OperationStatus } from './types.ts';
export type { OperationHandle, OperationStatus, OperationUpdate, Receipt } from './types.ts';

type DeltaEvidence = { proposalId: string; status: DeltaStatus['status']; txId?: string };
type ChainEvidence = { block?: number; scannedThrough: number; tip: number };

const word = /^0x[0-9a-f]{64}$/i;
const isBlock = (value: number) => Number.isSafeInteger(value) && value >= 0 && value <= 0xffffffff;

export function readOperationHandle(input: OperationHandle, accountId: string, guardian: string): OperationHandle {
  if (!input || input.version !== 1 || input.network !== 'testnet' ||
      input.accountId !== accountId || input.guardianCommitment !== guardian.toLowerCase() ||
      typeof input.proposalId !== 'string' || !word.test(input.proposalId) ||
      !Number.isSafeInteger(input.nonce) || input.nonce < 1 || !isBlock(input.scanFrom) ||
      (input.approvalExpiresAt !== undefined && (!isBlock(input.approvalExpiresAt) || input.approvalExpiresAt < input.scanFrom)) ||
      (input.txId === undefined) !== (input.txExpiresAt === undefined) ||
      (input.txId !== undefined && (typeof input.txId !== 'string' || !word.test(input.txId))) ||
      (input.txExpiresAt !== undefined && (!isBlock(input.txExpiresAt) || input.txExpiresAt < input.scanFrom))) {
    throw new PilotError('This operation handle is invalid or belongs to a different account, network or Guardian.');
  }
  // Snapshot caller-owned journal data before an asynchronous request can observe a mutation.
  return Object.freeze({ ...input, proposalId: input.proposalId.toLowerCase(), txId: input.txId?.toLowerCase() });
}

export async function readOperationDelta<T>(guardian: GuardianHttpClient, operation: OperationHandle,
  inspect: (delta: DeltaObject, summary: TransactionSummary, proposalId: string) => T,
  invalidEvidence: 'reject' | 'ignore' = 'reject'): Promise<T | null> {
  const delta = await guardian.getDelta(operation.accountId, operation.nonce).catch(error => {
    if (error instanceof GuardianHttpError && error.code === 'delta_not_found') return null;
    throw error;
  });
  if (!delta) return null;
  try {
    if (delta.accountId !== operation.accountId || delta.nonce !== operation.nonce) {
      throw new PilotError('Guardian returned a delta for a different account or nonce.');
    }
    const bytes = Uint8Array.from(atob(delta.deltaPayload.txSummary.data), char => char.charCodeAt(0));
    const summary = TransactionSummary.deserialize(bytes);
    try {
      const commitment = summary.toCommitment();
      try { return inspect(delta, summary, commitment.toHex()); }
      finally { commitment.free?.(); }
    } finally { summary.free?.(); }
  } catch (error) {
    if (invalidEvidence === 'ignore') return null;
    throw error;
  }
}

export async function scanOperation(
  rpc: RpcClient, operation: OperationHandle, from: number, tip: number,
): Promise<ChainEvidence> {
  const end = Math.min(tip, operation.txExpiresAt ?? tip);
  if (!operation.txId || from > end) return { tip, scannedThrough: Math.min(from - 1, end) };
  const records = await rpc.syncTransactions(from, end, [AccountId.fromHex(operation.accountId)]);
  try {
    const record = records.find(item => {
      const block = item.blockNum();
      if (!isBlock(block) || block < from || block > end) return false;
      const id = item.id();
      try {
        if (id.toHex() !== operation.txId) return false;
        const account = item.accountId();
        try { return account.toString() === operation.accountId; }
        finally { account.free?.(); }
      }
      finally { id.free?.(); }
    });
    return { tip, scannedThrough: end, block: record?.blockNum() };
  } finally { for (const record of records) record.free?.(); }
}

function proofMissedWindow(handle: OperationHandle, chain?: ChainEvidence): boolean {
  return !!chain && chain.block === undefined && handle.txExpiresAt !== undefined &&
    chain.tip > handle.txExpiresAt && chain.scannedThrough >= handle.txExpiresAt;
}

export function resolveOperation(
  handle: OperationHandle, delta: DeltaEvidence | null | undefined, chain?: ChainEvidence, canonicalNonce?: number,
  localExecution = false,
): OperationStatus {
  const same = delta?.proposalId === handle.proposalId;
  if (delta?.status === 'canonical' && !same) {
    // Contradictory sources (or a mixed-up saved txId) cannot identify a receipt.
    return { status: chain?.block !== undefined ? 'unknown' : 'replaced' };
  }
  const canonicalTxId = same && delta?.status === 'canonical' ? delta.txId : undefined;
  const boundToProposal = canonicalTxId !== undefined ? canonicalTxId === handle.txId : localExecution;
  if (chain?.block !== undefined && boundToProposal) {
    return { status: 'confirmed', receipt: { proposalId: handle.proposalId, txId: handle.txId, block: chain.block } };
  }
  if (same && delta?.status === 'canonical') {
    // A competing executor may have landed the same proposal with another transaction ID.
    return { status: 'confirmed', receipt: { proposalId: handle.proposalId } };
  }
  if (same && (delta?.status === 'candidate' || delta?.status === 'retained' || delta?.status === 'pending')) {
    return { status: 'pending' };
  }
  if ((delta === null || (same && delta?.status === 'discarded')) && proofMissedWindow(handle, chain) &&
      canonicalNonce !== undefined && canonicalNonce < handle.nonce) {
    return { status: 'expired' };
  }
  return { status: 'unknown' };
}

/** Share exact receipt matching between refresh() and lookup after a reload. */
export async function inspectOperation(
  handle: OperationHandle, guardian: GuardianHttpClient, rpc: RpcClient, from: number,
  activeAttempt?: { tip: number; canonicalNonce: number },
) {
  async function readChain() {
    if (!handle.txId) return undefined;
    if (activeAttempt) return scanOperation(rpc, handle, from, activeAttempt.tip);
    const header = await rpc.getBlockHeaderByNumber();
    try { return await scanOperation(rpc, handle, from, header.blockNum()); }
    finally { header.free?.(); }
  }
  const [deltaRead, chainRead] = await Promise.allSettled([readOperationDelta(guardian, handle, (stored, summary, proposalId) => {
    const evidence: DeltaEvidence = { proposalId, status: stored.status.status };
    if (proposalId === handle.proposalId && evidence.status === 'canonical' && handle.txId && stored.newCommitment) {
      try { evidence.txId = transactionIdFromDelta(stored.nonce, stored.prevCommitment, stored.newCommitment, summary); }
      catch { /* An incomplete account transition still permits a proposal-only receipt. */ }
    }
    return evidence;
  }), readChain()]);
  if (deltaRead.status === 'rejected') {
    const error = deltaRead.reason;
    if (error instanceof PilotError ||
        (error instanceof GuardianHttpError && error.status < 500 && error.status !== 429)) throw error;
  }
  const delta = deltaRead.status === 'fulfilled' ? deltaRead.value : undefined;
  const chain = chainRead.status === 'fulfilled' ? chainRead.value : undefined;
  let canonicalNonce = activeAttempt?.canonicalNonce;
  if (canonicalNonce === undefined && (delta === null || delta?.status === 'discarded') && proofMissedWindow(handle, chain)) {
    // A missing delta can also mean Guardian could not read the transaction that won this nonce.
    canonicalNonce = await guardian.getCanonicalNonce(handle.accountId).then(head => head.nonce, () => undefined);
  }
  return { delta, chain, result: resolveOperation(handle, delta, chain, canonicalNonce, !!activeAttempt) };
}
