import { NoteFile, Word, type RpcClient } from '@miden-sdk/miden-sdk';
import type { GuardianHttpClient } from '@openzeppelin/guardian-client';
import { summaryApprovalExpirationBlockNum } from '@openzeppelin/miden-multisig-client';
import { accountId } from './address.ts';
import { PilotError } from './errors.ts';
import { withNoteHandles } from './note-file.ts';
import { readOperationDelta, scanOperation } from './operations.ts';
import { reviewPayment } from './payment.ts';
import { verifyPaymentAccount } from './payment-account.ts';
import { checkPrivateClaimFileSize, inspectPrivateClaim, matchesExpectedClaimSender } from './private-notes.ts';
import { transactionIdFromDelta } from './transaction-id.ts';
import type { OperationHandle, PrivateNoteFile, PrivateSendReceipt } from './types.ts';

/** Snapshot all caller-owned data and bind the actual private file to the selected payer. */
export function readPrivateSendFile(file: PrivateNoteFile, operation: OperationHandle) {
  const { bytes: original, proposalId, senderId, recipientId, faucetId, amount, noteId } = file;
  checkPrivateClaimFileSize(original);
  if (proposalId !== operation.proposalId || accountId(senderId) !== operation.accountId) {
    throw new PilotError('This private note backup belongs to a different payment or sender.');
  }
  const bytes = new Uint8Array(original);
  const terms = inspectPrivateClaim(bytes, noteId, recipientId, faucetId, amount);
  const creatorMatches = terms.senderId === undefined
    ? matchesExpectedClaimSender(bytes, terms.noteId, terms.recipientId, operation.accountId)
    : terms.senderId === operation.accountId;
  if (!creatorMatches) throw new PilotError('The private note file does not match the reviewed sender and note ID.');
  const proof = terms.senderId === undefined ? undefined : withNoteHandles(own => {
    const inclusion = own(NoteFile.deserialize(bytes)).inclusionProof();
    if (!inclusion) throw new PilotError('The authenticated private note file has no inclusion proof.');
    const location = own(own(inclusion).location());
    const path = own(inclusion.notePath());
    const root = own(path.computeRoot(BigInt(location.blockNoteTreeIndex()), own(Word.fromHex(terms.noteId))));
    return { block: location.blockNum(), root: root.toHex() };
  });
  return { noteId: terms.noteId, faucetId: terms.faucetId, amount: terms.amount, proof };
}

/** Link the private file to its exact signed output and the canonical transaction reported by this RPC. */
export async function privateSendReceipt(guardian: GuardianHttpClient, rpc: RpcClient, operation: OperationHandle,
  file: ReturnType<typeof readPrivateSendFile>, feeFaucetId: string, check: () => void): Promise<PrivateSendReceipt | null> {
  check();
  const funding = await readOperationDelta(guardian, operation, (delta, summary, proposalId) => {
    if (proposalId !== operation.proposalId || delta.status.status !== 'canonical' || !delta.newCommitment) return null;
    const approvalExpiresAt = summaryApprovalExpirationBlockNum(summary);
    if (operation.approvalExpiresAt !== undefined && approvalExpiresAt !== operation.approvalExpiresAt) return null;
    verifyPaymentAccount(summary, operation.accountId, 'send');
    reviewPayment(summary, { kind: 'send', accountId: operation.accountId, feeFaucetId,
      noteId: file.noteId, faucetId: file.faucetId, amount: file.amount });
    return {
      txId: transactionIdFromDelta(delta.nonce, delta.prevCommitment, delta.newCommitment, summary),
      approvalExpiresAt,
      boundBlock: withNoteHandles(own => own(summary.blockCommitment()).toHex()),
    };
  }, 'ignore');
  check();
  if (!funding || (operation.txId !== undefined && funding.txId !== operation.txId)) return null;
  const { txId } = funding;
  const anchor = await rpc.getBlockHeaderByNumber(operation.scanFrom);
  try {
    check();
    if (anchor.blockNum() !== operation.scanFrom || withNoteHandles(own => own(anchor.commitment()).toHex()) !== funding.boundBlock) return null;
  } finally { anchor.free?.(); }
  const header = await rpc.getBlockHeaderByNumber();
  try {
    check();
    const tip = header.blockNum();
    // Guarded multisig applies its signed positive approval expiry to the kernel after signature verification.
    const end = Math.min(tip, funding.approvalExpiresAt ?? tip, operation.txExpiresAt ?? tip);
    const requested = { ...operation, txId };
    if (file.proof) {
      const { block: height, root } = file.proof;
      if (height < operation.scanFrom || height > end) return null;
      const { block } = await scanOperation(rpc, requested, height, height);
      check();
      if (block === undefined) return null;
      const inclusion = await rpc.getBlockHeaderByNumber(block);
      try {
        check();
        if (inclusion.blockNum() !== block || withNoteHandles(own => own(inclusion.noteRoot()).toHex()) !== root) return null;
      } finally { inclusion.free?.(); }
      return Object.freeze({ noteId: file.noteId, txId, block });
    }
    // Older approvals can have no expiry. Stop at the first matching account transaction or on cancellation.
    const pageSize = 128;
    for (let from = operation.scanFrom; from <= end; from += pageSize) {
      const { block } = await scanOperation(rpc, requested, from, Math.min(from + pageSize - 1, end));
      check();
      if (block !== undefined) return Object.freeze({ noteId: file.noteId, txId, block });
    }
    return null;
  } finally { header.free?.(); }
}
