import {
  AccountId, Felt, FeltArray, FungibleAsset, Note, NoteAssets, NoteMetadata,
  NoteRecipient, NoteScript, NoteStorage, NoteTag, NoteType, Word,
} from '@miden-sdk/miden-sdk';
import type { MidenNetworkName } from '../network.ts';
import { accountId } from '../address.ts';
import { withNativeHandles } from '../native-handles.ts';
import { expectedPayback, isNoteId, readSwapOffer, type readTerms } from './offer.ts';
import type { SwapAsset } from './types.ts';

type Terms = ReturnType<typeof readTerms>;
type CheckoutSwap = Readonly<{
  pay: SwapAsset; receive: SwapAsset;
  verifyReturn(makerId: string, paybackNoteId: string): boolean;
}>;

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
export function inspectCheckoutSwap(noteBytes: Uint8Array, noteId: string, takerId: string, network: MidenNetworkName): CheckoutSwap {
  const taker = accountId(takerId, network);
  const { terms, known, expectedId } = withNativeHandles(own => {
    const { terms, known, noteId: expectedId } = readSwapOffer(Uint8Array.from(noteBytes), noteId, taker, own, network);
    return { terms, known, expectedId };
  });
  // The verifier keeps ordinary JS values. The caller can release or overwrite the original note bytes.
  return Object.freeze({
    pay: terms.pay, receive: terms.receive,
    verifyReturn(makerId: string, paybackNoteId: string): boolean {
      if (!isNoteId(paybackNoteId)) return false;
      try {
        const maker = accountId(makerId, network);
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
