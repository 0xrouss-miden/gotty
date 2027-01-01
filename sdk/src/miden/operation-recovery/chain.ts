import { AccountId, TransactionSummary, type RpcClient } from '@miden-sdk/miden-sdk';
import { GuardianHttpError, type DeltaObject, type DeltaStatus, type GuardianHttpClient } from '@openzeppelin/guardian-client';
import { recordScope } from '../deployment.ts';
import { PilotError } from '../errors.ts';
import { matchesSerializedBytes, withNativeHandles } from '../native-handles.ts';
import { inOperationWindow, isBlock } from './handle.ts';
import { signedSummaryAnchor, transactionIdFromDelta } from '../transactions/id.ts';

import type { OperationHandle, OperationStatus } from './types.ts';

type DeltaEvidence = {
  proposalId: string; status: DeltaStatus['status']; txId?: string;
  signedWindow?: Pick<OperationHandle, 'scanFrom' | 'approvalExpiresAt'>;
};
type ChainEvidence = { block?: number; scannedThrough: number; tip: number };

export async function readOperationDelta<T>(guardian: GuardianHttpClient, operation: Pick<OperationHandle, 'accountId' | 'nonce'>,
  inspect: (delta: DeltaObject, summary: TransactionSummary, proposalId: string, bytes: Uint8Array) => T,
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
    return withNativeHandles(own => {
      const summary = own(TransactionSummary.deserialize(bytes));
      const change = own(summary.accountDelta());
      if (!matchesSerializedBytes(summary, bytes) || own(change.id()).toString() !== operation.accountId ||
          own(change.nonceDelta()).asInt() !== 1n) throw new Error('Guardian returned an inconsistent transaction summary.');
      return inspect(delta, summary, own(summary.toCommitment()).toHex(), bytes);
    });
  } catch (error) {
    if (invalidEvidence === 'ignore') return null;
    throw error;
  }
}

export async function rpcTip(rpc: Pick<RpcClient, 'getBlockHeaderByNumber'>): Promise<number> {
  const tip = await rpc.getBlockHeaderByNumber();
  try {
    const height = tip.blockNum();
    if (!isBlock(height)) throw new PilotError('The Miden RPC returned an invalid block height.');
    return height;
  } finally { tip.free?.(); }
}

/** An invalid response cannot prove absence, even if none of its rows match. */
export async function scanOperation(
  rpc: RpcClient, operation: OperationHandle, from: number, tip: number,
): Promise<ChainEvidence | undefined> {
  if (!isBlock(tip)) return;
  const end = Math.min(tip, operation.txExpiresAt ?? tip);
  if (!operation.txId || from > end) return { tip, scannedThrough: Math.min(from - 1, end) };
  const records = await rpc.syncTransactions(from, end, [AccountId.fromHex(operation.accountId)]);
  return withNativeHandles(own => {
    let block: number | undefined;
    for (const item of records.map(own)) {
      const height = item.blockNum();
      if (!isBlock(height) || height < from || height > end || own(item.accountId()).toString() !== operation.accountId) return;
      if (own(item.id()).toHex() !== operation.txId) continue;
      if (block !== undefined) return;
      block = height;
    }
    return { tip, scannedThrough: end, block };
  });
}

/** Find this payer's exact transaction after its signed anchor through the earliest applicable expiry. */
export async function findPaymentBlock(rpc: RpcClient, operation: OperationHandle,
  funding: { approvalExpiresAt?: number; boundBlock: string }, check: () => void,
  proof?: { block: number; root: string }): Promise<number | null> {
  check();
  const anchor = await rpc.getBlockHeaderByNumber(operation.scanFrom);
  try {
    check();
    if (anchor.blockNum() !== operation.scanFrom || withNativeHandles(own => own(anchor.commitment()).toHex()) !== funding.boundBlock) return null;
  } finally { anchor.free?.(); }
  const tip = await rpcTip(rpc);
  check();
  // Guarded multisig applies its signed positive approval expiry to the kernel after signature verification.
  const end = Math.min(tip, funding.approvalExpiresAt ?? tip, operation.txExpiresAt ?? tip);
  if (proof) {
    const { block: height, root } = proof;
    if (height <= operation.scanFrom || height > end) return null;
    const block = (await scanOperation(rpc, operation, height, height))?.block;
    check();
    if (block === undefined) return null;
    const inclusion = await rpc.getBlockHeaderByNumber(block);
    try {
      check();
      if (inclusion.blockNum() !== block || withNativeHandles(own => own(inclusion.noteRoot()).toHex()) !== root) return null;
    } finally { inclusion.free?.(); }
    return block;
  }
  // Older approvals can have no expiry. Stop at the first matching account transaction or on cancellation.
  const pageSize = 128;
  for (let from = operation.scanFrom; from <= end; from += pageSize) {
    const page = await scanOperation(rpc, operation, from, Math.min(from + pageSize - 1, end));
    check();
    if (!page) return null;
    if (page.block !== undefined) return page.block > operation.scanFrom ? page.block : null;
  }
  return null;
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
    // A competing proposal cannot settle a saved execution while its lookup is unavailable or contradictory.
    if (handle.txId && (!chain || chain.tip < handle.scanFrom || chain.block !== undefined)) return { status: 'unknown' };
    return { status: 'replaced' };
  }
  const canonicalTxId = same && delta?.status === 'canonical' ? delta.txId : undefined;
  const boundToProposal = canonicalTxId !== undefined ? canonicalTxId === handle.txId : localExecution;
  // The scan cursor is inclusive. Only the signed reference (also known on a live
  // execution without Guardian) must strictly precede the transaction.
  const reference = delta?.signedWindow?.scanFrom ?? (localExecution ? handle.scanFrom : undefined);
  if (boundToProposal && chain && inOperationWindow(handle, chain.block) &&
      (reference === undefined || chain.block > reference) &&
      (!delta?.signedWindow || inOperationWindow(delta.signedWindow, chain.block))) {
    return { status: 'confirmed', receipt: { ...recordScope(handle.network), proposalId: handle.proposalId, txId: handle.txId, block: chain.block } };
  }
  if (same && delta?.status === 'canonical') {
    // A competing executor may have landed the same proposal with another transaction ID.
    return { status: 'confirmed', receipt: { ...recordScope(handle.network), proposalId: handle.proposalId } };
  }
  if (same && (delta?.status === 'candidate' || delta?.status === 'retained' || delta?.status === 'pending')) {
    return { status: 'pending' };
  }
  if ((delta === null || (same && delta?.status === 'discarded')) && proofMissedWindow(handle, chain) &&
      canonicalNonce !== undefined && Number.isSafeInteger(canonicalNonce) && canonicalNonce >= 0 && canonicalNonce < handle.nonce) {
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
    return scanOperation(rpc, handle, from, activeAttempt?.tip ?? await rpcTip(rpc));
  }
  const [deltaRead, chainRead] = await Promise.allSettled([readOperationDelta(guardian, handle, (stored, summary, proposalId, bytes) => {
    const evidence: DeltaEvidence = { proposalId, status: stored.status.status };
    if (proposalId === handle.proposalId && handle.txId) {
      // Older handles can omit the approval expiry or start their scan before the signed block.
      const expiry = withNativeHandles(own => summary.userParams().map(own)[0].asInt());
      evidence.signedWindow = { scanFrom: signedSummaryAnchor(summary, bytes).block,
        approvalExpiresAt: expiry === 0n ? undefined : Number(expiry) };
    }
    if (proposalId === handle.proposalId && evidence.status === 'canonical' && handle.txId && stored.newCommitment) {
      try { evidence.txId = transactionIdFromDelta(stored.nonce, stored.prevCommitment, stored.newCommitment, summary); }
      catch { /* An incomplete account transition still permits a proposal-only receipt. */ }
    }
    return evidence;
  }), readChain()]);
  if (deltaRead.status === 'rejected') {
    const error = deltaRead.reason;
    if (error instanceof PilotError ||
        (error instanceof GuardianHttpError && error.status < 500 && error.status !== 408 && error.status !== 429)) throw error;
  }
  const delta = deltaRead.status === 'fulfilled' ? deltaRead.value : undefined;
  let chain = chainRead.status === 'fulfilled' ? chainRead.value : undefined;
  let canonicalNonce = activeAttempt?.canonicalNonce;
  if (canonicalNonce === undefined && (delta === null || delta?.status === 'discarded') && proofMissedWindow(handle, chain)) {
    // A missing delta can also mean Guardian could not read the transaction that won this nonce.
    canonicalNonce = await guardian.getCanonicalNonce(handle.accountId)
      .then(head => head.accountId === handle.accountId ? head.nonce : undefined, () => undefined);
  }
  // The cursor may have passed a late index entry. Recheck the original window before
  // settling a canonical delta or declaring expiry, even when the tip hasn't advanced.
  const checkExpiry = (delta === null || delta?.status === 'discarded') && canonicalNonce !== undefined &&
    canonicalNonce < handle.nonce && handle.txExpiresAt !== undefined && chain !== undefined && chain.tip > handle.txExpiresAt;
  if ((checkExpiry || delta?.status === 'canonical') && from > handle.scanFrom && chain && chain.block === undefined) {
    chain = await scanOperation(rpc, handle, handle.scanFrom, chain.tip).catch(() => undefined);
  }
  // An inclusion that disagrees with Guardian's expired, unchanged account needs reconciliation.
  return { delta, chain, result: resolveOperation(handle, delta, chain, canonicalNonce, !!activeAttempt && !checkExpiry) };
}
