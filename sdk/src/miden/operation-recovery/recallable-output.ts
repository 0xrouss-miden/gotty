import {
  AccountId, InputNote, NoteFile, NoteId, NoteScript, NoteTag, NoteType, TransactionSummary,
  type Note, type NoteAssets, type RpcClient,
} from '@miden-sdk/miden-sdk';
import type { GuardianHttpClient } from '@openzeppelin/guardian-client';
import { noteToBase64 } from '@openzeppelin/miden-multisig-client';
import { nativeHandleScope, withNativeHandles, type OwnNativeHandle } from '../native-handles.ts';
import { findPaymentBlock, readOperationDelta } from './chain.ts';
import { verifyPaymentAccount } from '../transactions/account-effects.ts';
import { reviewPayment } from '../transactions/vault-effects.ts';
import type { VerifiedClaimInput } from '../notes/private.ts';
import { validateReclaimAtBlock, verifyRecallableFundingOutput, type RecallableNoteTerms } from '../notes/recallable.ts';
import { signedSummaryAnchor, transactionIdFromDelta } from '../transactions/id.ts';
import type { OperationHandle } from './types.ts';

type Funding = RecallableNoteTerms & Readonly<{ noteId: string; txId: string; block: number }>;
export type RecallableFundingResult =
  | Readonly<{ status: 'unavailable'; cause?: unknown }>
  | (Funding & Readonly<{ status: 'spent'; spentAtBlock: number }>)
  | (Funding & Readonly<{ status: 'tooEarly'; observedTip: number }>)
  | (Funding & Readonly<{ status: 'ready'; input: VerifiedClaimInput; authenticatedNoteFile: Uint8Array }>);

const unavailable = Object.freeze({ status: 'unavailable' } as const);

// Keep service failures separate from completed reads whose evidence does not match.
class LookupFailure extends Error {}
async function lookup<T>(request: Promise<T>): Promise<T> {
  try { return await request; }
  catch (cause) { throw new LookupFailure('The payment lookup failed.', { cause }); }
}
const isBlock = (n: number) => Number.isSafeInteger(n) && n >= 0 && n <= 0xffffffff;
function requireMatch(condition: unknown): asserts condition {
  if (!condition) throw new Error('Inconsistent recallable payment evidence.');
}

function paymentAsset(assets: NoteAssets, feeFaucetId: string, own: OwnNativeHandle) {
  const entries = assets.assets().map(own);
  requireMatch(entries.length === 1 && entries[0].kind() === 'fungible');
  const asset = own(entries[0].asFungible()), faucetId = own(asset.faucetId()).toString(), amount = asset.amount();
  // Testnet USDCx has its callback flag set. The issuer ID binds that flag in both forms of the note.
  requireMatch(faucetId === feeFaucetId && amount > 0n);
  return { faucetId, amount };
}

function paymentTerms(note: Note, operation: OperationHandle, feeFaucetId: string, own: OwnNativeHandle): RecallableNoteTerms {
  const recipient = own(note.recipient()), metadata = own(note.metadata());
  requireMatch(own(own(recipient.script()).root()).toHex() === own(own(NoteScript.p2ide()).root()).toHex() &&
    metadata.noteType() === NoteType.Public && own(metadata.sender()).toString() === operation.accountId && !note.attachments().map(own).length);
  const storage = own(recipient.storage()).items().map(own);
  requireMatch(storage.length === 6 && storage[5].asInt() === 0n);
  const senderId = own(AccountId.fromPrefixSuffix(storage[1], storage[0])).toString();
  const target = own(AccountId.fromPrefixSuffix(storage[3], storage[2])), recipientId = target.toString();
  requireMatch(senderId === operation.accountId && senderId !== recipientId &&
    own(metadata.tag()).asU32() === own(NoteTag.withAccountTarget(target)).asU32());
  const reclaimAtBlock = Number(storage[4].asInt());
  validateReclaimAtBlock(reclaimAtBlock, operation.scanFrom);

  return { senderId, recipientId, ...paymentAsset(own(note.assets()), feeFaucetId, own), reclaimAtBlock };
}

/** Read one public output signed by this payer. Only a proven funding can lead to a nullifier lookup. */
export async function readRecallableFunding(guardian: GuardianHttpClient, rpc: RpcClient, operation: OperationHandle,
  originalNoteId: string, feeFaucetId: string, check: () => void): Promise<RecallableFundingResult> {
  check();
  if (typeof originalNoteId !== 'string' || !/^0x[0-9a-f]{64}$/i.test(originalNoteId)) return unavailable;
  const noteId = originalNoteId.toLowerCase();
  const scope = nativeHandleScope(), { own } = scope;
  try {
    const signed = await lookup(readOperationDelta(guardian, operation, (delta, summary, proposalId) => {
      check();
      requireMatch(proposalId === operation.proposalId && delta.status.status === 'canonical' && delta.newCommitment);
      const bytes = Uint8Array.from(summary.serialize()), anchor = signedSummaryAnchor(summary, bytes);
      requireMatch(anchor.block === operation.scanFrom);
      const txId = transactionIdFromDelta(delta.nonce, delta.prevCommitment, delta.newCommitment, summary);
      requireMatch(!operation.txId || txId === operation.txId);
      verifyPaymentAccount(summary, operation.accountId, 'send');
      return withNativeHandles(keep => {
        const matching = keep(summary.outputNotes()).notes().map(keep).filter(output => keep(output.id()).toString() === noteId);
        requireMatch(matching.length === 1);
        const metadata = keep(matching[0].metadata());
        requireMatch(metadata.noteType() === NoteType.Public && keep(metadata.sender()).toString() === operation.accountId &&
          keep(metadata.tag()).asU32() !== 0xfee);
        const assets = matching[0].assets();
        requireMatch(assets);
        const asset = paymentAsset(keep(assets), feeFaucetId, keep);
        reviewPayment(summary, { kind: 'send', accountId: operation.accountId, noteId, feeFaucetId, ...asset });
        const full = matching[0].intoFull();
        if (full) paymentTerms(keep(full), operation, feeFaucetId, keep);
        const expiry = Number(summary.userParams().map(keep)[0].asInt());
        const approvalExpiresAt = expiry || undefined;
        requireMatch(isBlock(expiry) && (!approvalExpiresAt || approvalExpiresAt > operation.scanFrom) &&
          (operation.approvalExpiresAt === undefined || operation.approvalExpiresAt === approvalExpiresAt));
        return { txId, boundBlock: anchor.commitment, approvalExpiresAt, bytes };
      });
    }, 'ignore'));
    check();
    if (!signed) return unavailable;

    // Even a reduced Guardian output identifies this exact public note. The RPC body supplies the
    // six signed fields, which must reconstruct the output under the proposal's original salt.
    const fetched = (await lookup(rpc.getNotesById([NoteId.fromHex(noteId)]))).map(own);
    check();
    requireMatch(fetched.length === 1);
    const [record] = fetched, rpcMetadata = own(record.metadata);
    requireMatch(own(record.noteId).toString() === noteId && record.noteType === NoteType.Public && rpcMetadata.noteType() === NoteType.Public &&
      own(rpcMetadata.sender()).toString() === operation.accountId && !record.attachments.map(own).length);
    const body = record.note;
    requireMatch(body);
    const note = own(body);
    requireMatch(own(note.id()).toString() === noteId);
    const terms = paymentTerms(note, operation, feeFaucetId, own);
    requireMatch(own(rpcMetadata.tag()).asU32() === own(own(note.metadata()).tag()).asU32());
    const summary = own(TransactionSummary.deserialize(signed.bytes));
    requireMatch(verifyRecallableFundingOutput(summary, terms) === noteId);

    const proof = own(record.inclusionProof), location = own(proof.location());
    const inclusion = Object.freeze({ block: location.blockNum(), index: location.blockNoteTreeIndex() });
    requireMatch(isBlock(inclusion.block) && Number.isSafeInteger(inclusion.index) && inclusion.index >= 0);
    const root = own(own(proof.notePath()).computeRoot(BigInt(inclusion.index), own(note.commitment()))).toHex();
    const block = await lookup(findPaymentBlock(rpc, { ...operation, txId: signed.txId }, signed, check, { block: inclusion.block, root }));
    check();
    if (block === null) return unavailable;
    const funding = { ...terms, noteId, txId: signed.txId, block };

    const header = own(await lookup(rpc.getBlockHeaderByNumber()));
    check();
    const observedTip = header.blockNum(), hash = own(header.commitment()).toHex();
    requireMatch(isBlock(observedTip) && observedTip >= block);
    const nullifier = own(note.nullifier());
    const spentAtBlock = await lookup(rpc.getNullifierCommitHeight(nullifier, block));
    check();
    const anchor = own(await lookup(rpc.getBlockHeaderByNumber(observedTip)));
    check();
    requireMatch(anchor.blockNum() === observedTip && own(anchor.commitment()).toHex() === hash);
    if (spentAtBlock !== undefined) {
      requireMatch(isBlock(spentAtBlock) && spentAtBlock >= block && spentAtBlock <= observedTip);
      return Object.freeze({ ...funding, status: 'spent', spentAtBlock });
    }
    if (observedTip < terms.reclaimAtBlock) return Object.freeze({ ...funding, status: 'tooEarly', observedTip });
    const file = own(NoteFile.fromInputNote(own(InputNote.authenticated(note, proof))));
    const input = Object.freeze({ noteId, senderId: terms.senderId, nullifier: nullifier.toHex(), inclusion, serializedNote: noteToBase64(note) });
    return Object.freeze({ ...funding, status: 'ready', input, authenticatedNoteFile: Uint8Array.from(file.serialize()) });
  } catch (error) {
    check();
    if (error instanceof LookupFailure) return { status: 'unavailable', cause: error.cause };
    return unavailable;
  } finally { scope.close(); }
}
