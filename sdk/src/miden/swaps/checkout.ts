import {
  AccountId, Felt, FeltArray, FungibleAsset, Note, NoteAssets, NoteFile, NoteId, NoteMetadata,
  NoteRecipient, NoteScript, NoteStorage, NoteTag, NoteType, Word,
} from '@miden-sdk/miden-sdk';
import { accountId } from '../address.ts';
import { PilotError } from '../errors.ts';
import { matchesSerializedBytes, withNativeHandles } from '../native-handles.ts';
import { expectedPayback, readTerms } from './offer.ts';
import type { SwapAsset } from './types.ts';

type Terms = ReturnType<typeof readTerms>;
type CheckoutSwap = Readonly<{
  pay: SwapAsset; receive: SwapAsset;
  verifyReturn(makerId: string, paybackNoteId: string): boolean;
}>;

const isNoteId = (id: unknown): id is string => typeof id === 'string' && /^0x[0-9a-f]{64}$/i.test(id) && id.length === 66;

/** Rebuild the Expected file's original SWAP with the maker supplied by the authenticated review. */
function offerIdForMaker(terms: Terms, maker: AccountId): string {
  return withNativeHandles(own => {
    const storage = own(new NoteStorage(new FeltArray(terms.slots.map(slot => new Felt(slot)))));
    const recipient = own(new NoteRecipient(own(new Word(terms.serial)), own(NoteScript.swap()), storage));
    const asset = own(new FungibleAsset(own(AccountId.fromHex(terms.receive.faucetId)), terms.receive.amount));
    const metadata = own(new NoteMetadata(maker, NoteType.Private, own(new NoteTag(terms.tag))));
    const offer = own(new Note(own(new NoteAssets([asset])), metadata, recipient));
    return own(offer.id()).toString();
  });
}

/** Inspect the offer locally. Its inclusion and availability are checked later by prepareSwapFill. */
export function inspectCheckoutSwap(noteBytes: Uint8Array, noteId: string, takerId: string): CheckoutSwap {
  const taker = accountId(takerId);
  if (!isNoteId(noteId)) throw new PilotError('Supply the original swap note ID.');
  const expectedId = noteId.toLowerCase();
  const bytes = Uint8Array.from(noteBytes);
  const { terms, known } = withNativeHandles(own => {
    let file: NoteFile;
    try {
      if (own(NoteId.fromHex(expectedId)).toString() !== expectedId) throw new Error();
      file = own(NoteFile.deserialize(bytes));
    } catch { throw new PilotError('Supply the original swap note file and ID.'); }
    if (!matchesSerializedBytes(file, bytes)) throw new PilotError('The swap file contains data outside its canonical encoding.');
    const full = file.note();
    const details = full ?? file.noteDetails();
    if (!details) throw new PilotError('The swap file has no offer details.');
    own(details);
    const terms = readTerms(details);
    if (full) {
      const metadata = own(full.metadata());
      if (own(full.id()).toString() !== expectedId || metadata.noteType() !== NoteType.Private ||
          own(metadata.tag()).asU32() !== terms.tag || full.attachments().map(own).length) {
        throw new PilotError('The offer ID or metadata differs from this private SWAP.');
      }
      const maker = own(metadata.sender());
      return { terms, known: { maker: maker.toString(), payback: expectedPayback(terms, maker, taker) } };
    }
    const tag = file.noteTag();
    const hint = tag && own(tag).asU32();
    if (hint && hint !== terms.tag) throw new PilotError('The file tag differs from the swap asset pair.');
    return { terms, known: undefined };
  });
  // The verifier keeps ordinary JS values. The caller can release or overwrite the original note bytes.
  return Object.freeze({
    pay: terms.pay, receive: terms.receive,
    verifyReturn(makerId: string, paybackNoteId: string): boolean {
      if (!isNoteId(paybackNoteId)) return false;
      try {
        const maker = accountId(makerId);
        const payback = paybackNoteId.toLowerCase();
        if (known) return maker === known.maker && payback === known.payback;
        return withNativeHandles(own => {
          const sender = own(AccountId.fromHex(maker));
          return offerIdForMaker(terms, sender) === expectedId && expectedPayback(terms, sender, taker) === payback;
        });
      } catch { return false; }
    },
  });
}
