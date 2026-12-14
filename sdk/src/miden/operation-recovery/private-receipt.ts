import { AccountId, Note, NoteFile, NoteScript, NoteTag, NoteType, Word, type RpcClient, type TransactionSummary } from '@miden-sdk/miden-sdk';
import type { GuardianHttpClient } from '@openzeppelin/guardian-client';
import { summaryApprovalExpirationBlockNum } from '@openzeppelin/miden-multisig-client';
import { accountId } from '../address.ts';
import { PilotError } from '../errors.ts';
import { matchesNoteFileEncoding, withNoteHandles, type OwnNoteHandle } from '../notes/handles.ts';
import { findPaymentBlock, readOperationDelta } from './chain.ts';
import { reviewFungibleEffects, reviewNonFungibleSendEffects } from '../transactions/vault-effects.ts';
import { verifyPaymentAccount } from '../transactions/account-effects.ts';
import { checkPrivateClaimFileSize, expectedPrivatePaymentNote, inspectPrivateFungibleClaim, inspectPrivateNonFungibleClaim } from '../notes/private.ts';
import { transactionIdFromDelta } from '../transactions/id.ts';
import type { FungibleAmount, NonFungibleAsset } from '../account/types.ts';
import type { PrivateFungibleNoteFile, PrivateNonFungibleNoteFile, PrivateNoteFile } from '../notes/types.ts';
import type { PrivateSendReceipt } from './receipts.ts';
import type { OperationHandle } from './types.ts';

/** An approval requires the full output. A canonical receipt may use Miden's commitment to the original note. */
function privateOutputId(summary: TransactionSummary, note: Note, senderId: string, allowReduced: boolean): string {
  return withNoteHandles(own => {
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
}

export function verifyPrivateFungibleOutput(summary: TransactionSummary, note: Note, senderId: string,
  assets: readonly FungibleAmount[], feeFaucetId: string, allowReduced = false): bigint {
  return reviewFungibleEffects(summary, { accountId: senderId, feeFaucetId, outputId: privateOutputId(summary, note, senderId, allowReduced),
    changes: assets.map(({ faucetId, amount }) => [faucetId, -amount]) });
}

function checkPrivateNonFungibleTarget(note: Note, own: OwnNoteHandle): void {
  const recipient = own(note.recipient()), metadata = own(note.metadata());
  const items = own(recipient.storage()).items().map(own);
  if (own(own(recipient.script()).root()).toHex() !== own(own(NoteScript.p2id()).root()).toHex() ||
      items.length !== 4 || items[2].asInt() !== 0n || items[3].asInt() !== 0n || note.attachments().map(own).length ||
      own(metadata.tag()).asU32() !== own(NoteTag.withAccountTarget(own(AccountId.fromPrefixSuffix(items[1], items[0])))).asU32()) {
    throw new PilotError('The private output must be a standard P2ID tagged for its recipient.');
  }
}

export function verifyPrivateNonFungibleOutput(summary: TransactionSummary, note: Note, senderId: string,
  asset: NonFungibleAsset, feeFaucetId: string, allowReduced = false): bigint {
  const outputId = privateOutputId(summary, note, senderId, allowReduced);
  withNoteHandles(own => checkPrivateNonFungibleTarget(note, own));
  return reviewNonFungibleSendEffects(summary, note, { accountId: senderId, feeFaucetId, outputId, asset });
}

/** Snapshot all caller-owned data and bind the actual private file to the selected payer. */
export function readPrivateSendFile(file: PrivateNoteFile | PrivateFungibleNoteFile | PrivateNonFungibleNoteFile, operation: OperationHandle) {
  const { bytes: original, proposalId, senderId, recipientId, noteId } = file;
  checkPrivateClaimFileSize(original);
  if (proposalId !== operation.proposalId || accountId(senderId) !== operation.accountId) {
    throw new PilotError('This private note backup belongs to a different payment or sender.');
  }
  const scalar = 'faucetId' in file || 'amount' in file;
  if (Number(scalar) + Number('assets' in file) + Number('asset' in file) !== 1) {
    throw new PilotError('The private payment backup must describe its assets exactly once.');
  }
  const bytes = new Uint8Array(original);
  const terms = 'asset' in file
    ? inspectPrivateNonFungibleClaim(bytes, noteId, recipientId, file.asset)
    : inspectPrivateFungibleClaim(bytes, noteId, recipientId,
      'assets' in file ? file.assets : [{ faucetId: file.faucetId, amount: file.amount }], 'original');
  return withNoteHandles(own => {
    const backup = own(NoteFile.deserialize(bytes));
    const full = backup.note();
    const details = full ? undefined : backup.noteDetails();
    const note = full ? own(full) : details && expectedPrivatePaymentNote(own(details), terms.recipientId, operation.accountId, own);
    if (!note || own(note.id()).toString() !== terms.noteId) {
      throw new PilotError('The private note file does not match the reviewed sender and note ID.');
    }
    const metadata = own(note.metadata());
    if (own(metadata.sender()).toString() !== operation.accountId) throw new PilotError('The private note has a different sender.');
    if ('asset' in terms) checkPrivateNonFungibleTarget(note, own);
    let proof: { block: number; root: string } | undefined;
    if (full) {
      const inclusion = backup.inclusionProof();
      if (!inclusion) throw new PilotError('The authenticated private note file has no inclusion proof.');
      const location = own(own(inclusion).location());
      const path = own(inclusion.notePath());
      const root = own(path.computeRoot(BigInt(location.blockNoteTreeIndex()), own(Word.fromHex(terms.noteId))));
      proof = { block: location.blockNum(), root: root.toHex() };
    } else if (!scalar) {
      const tag = backup.noteTag();
      if (!tag || own(tag).asU32() !== own(metadata.tag()).asU32() || backup.afterBlockNum() !== operation.scanFrom) {
        throw new PilotError('The backup’s discovery tag or initial block differs from the original private payment.');
      }
    }
    return { noteId: terms.noteId, ...('asset' in terms ? { asset: terms.asset } : { assets: terms.assets }),
      noteBytes: Uint8Array.from(note.serialize()), proof,
      faucetId: 'assets' in terms && terms.assets.length === 1 ? terms.assets[0].faucetId : undefined };
  });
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
    withNoteHandles(own => {
      const note = own(Note.deserialize(file.noteBytes));
      if ('asset' in file) verifyPrivateNonFungibleOutput(summary, note, operation.accountId, file.asset, feeFaucetId, true);
      else verifyPrivateFungibleOutput(summary, note, operation.accountId, file.assets, feeFaucetId, true);
    });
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
