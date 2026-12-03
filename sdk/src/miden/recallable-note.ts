import {
  AccountId, Felt, FeltArray, FungibleAsset, Note, NoteAssets, NoteMetadata, NoteRecipient, NoteScript, NoteStorage,
  NoteTag, NoteType, Poseidon2, Word, type TransactionSummary,
} from '@miden-sdk/miden-sdk';
import { validateAmount } from './amount.ts';
import { PilotError } from './errors.ts';
import { matchesNoteFileEncoding, noteAssetCount, withNoteHandles } from './note-file.ts';
import { signedSummaryAnchor } from './transaction-id.ts';

export type RecallableNoteTerms = Readonly<{
  senderId: string; recipientId: string; faucetId: string; amount: bigint; reclaimAtBlock: number;
}>;

export function validateReclaimAtBlock(value: unknown, boundBlock?: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 0xffff_ffff) {
    throw new PilotError('Enter a positive absolute Miden block height within the u32 range.');
  }
  if (boundBlock !== undefined && value <= boundBlock) {
    throw new PilotError('The reclaim height must be after the funding proposal’s bound block.');
  }
  return value;
}

/** Rebuild the public P2IDE committed by Guardian 0.20's built-in P2ID proposal. The caller owns the note. */
export function buildRecallablePublicNote(summary: TransactionSummary, terms: RecallableNoteTerms): Note {
  const height = validateReclaimAtBlock(terms.reclaimAtBlock, signedSummaryAnchor(summary).block);
  return withNoteHandles(own => {
    const sender = own(AccountId.fromHex(terms.senderId)), recipient = own(AccountId.fromHex(terms.recipientId));
    if (sender.toString() === recipient.toString()) throw new PilotError('Choose a different recipient for the recallable payment.');
    const faucet = own(AccountId.fromHex(terms.faucetId));
    if ((own(faucet.prefix()).asInt() & (1n << 5n)) !== 0n) throw new PilotError('The recallable payment requires an asset without transfer callbacks.');
    const asset = own(new FungibleAsset(faucet, validateAmount(terms.amount)));
    // Guardian derives both P2ID and P2IDE serials with Poseidon2 over the signed salt followed by a zero word.
    const params = summary.userParams();
    if (params.length !== 6) {
      params.forEach(own);
      throw new PilotError('The funding proposal has an unrecognized signed salt.');
    }
    // The first two user params are the approval expiry and a reserved felt. FeltArray consumes the remaining four.
    own(params[0]);
    own(params[1]);
    const zero = own(new Word(new BigUint64Array(4)));
    const serial = own(Poseidon2.hashElements(new FeltArray([...params.slice(2), ...zero.toFelts()])));
    const storage = own(new NoteStorage(new FeltArray([
      sender.suffix(), sender.prefix(), recipient.suffix(), recipient.prefix(), new Felt(BigInt(height)), new Felt(0n),
    ])));
    const target = own(new NoteRecipient(serial, own(NoteScript.p2ide()), storage));
    const metadata = own(new NoteMetadata(sender, NoteType.Public, own(NoteTag.withAccountTarget(recipient))));
    return new Note(own(new NoteAssets([asset])), metadata, target);
  });
}

/** Bind the funding output to its signed summary, including the metadata and bytes supplied by a full output. */
export function verifyRecallableFundingOutput(summary: TransactionSummary, terms: RecallableNoteTerms): string {
  return withNoteHandles(own => {
    const expected = own(buildRecallablePublicNote(summary, terms));
    const id = own(expected.id()).toString(), expectedMetadata = own(expected.metadata());
    const [output, extra] = own(summary.outputNotes()).notes().map(own).filter(note => own(note.id()).toString() === id);
    const mismatch = () => { throw new PilotError('The funding output differs from the reviewed recallable payment.'); };
    if (!output || extra) return mismatch();
    const metadata = own(output.metadata());
    if (metadata.noteType() !== NoteType.Public || own(metadata.sender()).toString() !== own(expectedMetadata.sender()).toString() ||
        own(metadata.tag()).asU32() !== own(expectedMetadata.tag()).asU32() ||
        own(output.recipientDigest()).toHex() !== own(own(expected.recipient()).digest()).toHex()) return mismatch();
    const assets = output.assets();
    if (!assets || noteAssetCount(own(assets)) !== 1) return mismatch();
    const [asset] = assets.fungibleAssets().map(own);
    if (!asset || own(asset.faucetId()).toString() !== terms.faucetId.toLowerCase() || asset.amount() !== terms.amount) return mismatch();
    const full = output.intoFull();
    if (full && !matchesNoteFileEncoding(own(full), expected.serialize())) return mismatch();
    return id;
  });
}
