import { NoteFile, NoteType, Word, type Note, type RpcClient, type TransactionSummary } from '@miden-sdk/miden-sdk';
import type { GuardianHttpClient } from '@openzeppelin/guardian-client';
import { summaryApprovalExpirationBlockNum } from '@openzeppelin/miden-multisig-client';
import { accountId } from './address.ts';
import { PilotError } from './errors.ts';
import { matchesNoteFileEncoding, withNoteHandles } from './note-file.ts';
import { findPaymentBlock, readOperationDelta } from './operations.ts';
import { reviewFungibleEffects, reviewPayment } from './payment.ts';
import { verifyPaymentAccount } from './payment-account.ts';
import { checkPrivateClaimFileSize, inspectPrivateClaim, matchesExpectedClaimSender } from './private-notes.ts';
import { transactionIdFromDelta } from './transaction-id.ts';
import type { FungibleAmount, OperationHandle, PrivateNoteFile, PrivateSendReceipt } from './types.ts';

/** An approval requires the full output. A canonical receipt may use Miden's commitment to the original note. */
export function verifyPrivateFungibleOutput(summary: TransactionSummary, note: Note, senderId: string,
  assets: readonly FungibleAmount[], feeFaucetId: string, allowReduced = false): bigint {
  const noteId = withNoteHandles(own => {
    const id = own(note.id()).toString();
    const metadata = own(note.metadata());
    const output = own(summary.outputNotes()).notes().map(own).find(item => own(item.id()).toString() === id);
    if (!output || metadata.noteType() !== NoteType.Private || own(metadata.sender()).toString() !== senderId) {
      throw new PilotError('The proposed output differs from the private payment.');
    }
    const full = output.intoFull();
    if (full ? !matchesNoteFileEncoding(own(full), note.serialize()) : !allowReduced) {
      throw new PilotError('The full private output differs from the original payment note.');
    }
    return id;
  });
  return reviewFungibleEffects(summary, { accountId: senderId, feeFaucetId, outputId: noteId,
    changes: assets.map(({ faucetId, amount }) => [faucetId, -amount]) });
}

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
  const block = await findPaymentBlock(rpc, { ...operation, txId }, funding, check, file.proof);
  return block === null ? null : Object.freeze({ noteId: file.noteId, txId, block });
}
