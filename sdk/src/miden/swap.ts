import {
  AccountId, buildSwapTag, Felt, FeltArray, FungibleAsset, Note, NoteAssets, NoteFile,
  NoteId, NoteMetadata, NoteRecipient, NoteScript, NoteStorage, NoteTag, NoteType, Word,
  type MidenClient, type NoteDetails, type RpcClient, type TransactionSummary,
} from '@miden-sdk/miden-sdk';
import { whileActive } from '../lifetime.ts';
import { validateAmount } from './amount.ts';
import { PilotError } from './errors.ts';
import { reviewFungibleEffects } from './payment.ts';
import { storeAuthenticatedNote } from './private-notes.ts';
import type { SwapAsset, SwapFillDisclosure, SwapFillOptions } from './types.ts';
import type { MidenNetwork } from './wallet.ts';

type SwapTerms = { pay: SwapAsset; receive: SwapAsset };
export type VerifiedSwapOffer = SwapTerms & {
  noteId: string; makerId: string; paybackNoteId: string; inclusion: { block: number; index: number };
};

type Own = <T extends { free(): void }>(handle: T) => T;

/** Release temporary WASM objects before returning parsed values or a verification result. */
export function withSwapHandles<T>(action: (own: Own) => T): T {
  const handles: { free(): void }[] = [];
  try { return action(handle => { handles.push(handle); return handle; }); }
  finally { for (const handle of handles.reverse()) handle.free?.(); }
}

export function matchesNoteFileEncoding(file: NoteFile, bytes: Uint8Array): boolean {
  const encoded = file.serialize();
  return encoded.length === bytes.length && encoded.every((byte, index) => byte === bytes[index]);
}

function swapAsset(asset: FungibleAsset, own: Own): SwapAsset {
  return Object.freeze({ faucetId: own(asset.faucetId()).toString(), amount: validateAmount(asset.amount()) });
}

export function readTerms(details: Note | NoteDetails) {
  return withSwapHandles(own => {
    const recipient = own(details.recipient());
    const slots = own(recipient.storage()).items().map(own).map(item => item.asInt());
    if (own(own(recipient.script()).root()).toHex() !== own(own(NoteScript.swap()).root()).toHex() || slots.length !== 16 ||
        slots[12] !== BigInt(NoteType.Private) || slots[14] !== 0n || slots[15] !== 0n) {
      throw new PilotError('Choose a standard SWAP offer with a private return note.');
    }
    const assets = own(details.assets());
    const [offered, extra] = assets.fungibleAssets().map(own);
    if (!offered || extra || assets.nonFungibleAssets().map(own).length) throw new PilotError('The swap must offer exactly one fungible asset.');
    // The standard SWAP script encodes the requested asset as its vault key and value.
    const word = (offset: number) => own(new Word(new BigUint64Array(slots.slice(offset, offset + 4))));
    const key = word(0), value = word(4);
    let requested: FungibleAsset;
    try { requested = own(FungibleAsset.fromVaultEntry(key, value)); }
    catch { throw new PilotError('The swap must request one fungible asset.'); }
    if (own(requested.vaultKey()).toHex() !== key.toHex() || own(requested.intoWord()).toHex() !== value.toHex()) {
      throw new PilotError('The requested swap asset has an invalid encoding.');
    }
    const pay = swapAsset(requested, own), receive = swapAsset(offered, own);
    if (pay.faucetId === receive.faucetId) throw new PilotError('Choose a swap between two different token issuers.');
    const tag = own(buildSwapTag({ type: 'private', offer: { token: own(offered.faucetId()), amount: receive.amount },
      request: { token: own(requested.faucetId()), amount: pay.amount } })).asU32();
    return { pay, receive, tag, slots, serial: own(recipient.serialNum()).toU64s(), paybackDigest: word(8).toHex(), paybackTag: slots[13] };
  });
}

const GOLDILOCKS_MODULUS = 0xffffffff00000001n;

export function randomSwapWord(): BigUint64Array {
  // Reject out-of-field samples instead of reducing a uniformly random u64 modulo the field.
  const values = new BigUint64Array(4);
  do { crypto.getRandomValues(values); } while (values.some(value => value >= GOLDILOCKS_MODULUS));
  return values;
}

export function swapPaybackRecipient(offerSerial: BigUint64Array, maker: AccountId): NoteRecipient {
  const serial = offerSerial.slice();
  // miden-standards 0.17.1 derives the return serial by incrementing the first Goldilocks element.
  serial[0] = (serial[0] + 1n) % GOLDILOCKS_MODULUS;
  return withSwapHandles(own => new NoteRecipient(own(new Word(serial)), own(NoteScript.p2id()),
    own(new NoteStorage(new FeltArray([maker.suffix(), maker.prefix(), new Felt(0n), new Felt(0n)])))));
}

export function expectedPayback(terms: ReturnType<typeof readTerms>, maker: AccountId, takerId: string): string {
  return withSwapHandles(own => {
    const tag = own(NoteTag.withAccountTarget(maker));
    const target = own(swapPaybackRecipient(terms.serial, maker));
    if (terms.paybackDigest !== own(target.digest()).toHex() || terms.paybackTag !== BigInt(tag.asU32())) {
      throw new PilotError('The private swap return does not target the maker of this offer.');
    }
    const asset = own(new FungibleAsset(own(AccountId.fromHex(terms.pay.faucetId)), terms.pay.amount));
    const metadata = own(new NoteMetadata(own(AccountId.fromHex(takerId)), NoteType.Private, tag));
    const note = own(new Note(own(new NoteAssets([asset])), metadata, target));
    return own(note.id()).toString();
  });
}

/** Decode locally. Look up only the selected ID after consent and authenticate the offer before sharing it with Guardian. */
export async function prepareSwapOffer(
  client: MidenClient, rpc: Pick<RpcClient, 'getNotesById' | 'getBlockHeaderByNumber'>, network: MidenNetwork,
  accountId: string, { noteBytes, noteId: originalId, confirmDisclosure }: SwapFillOptions, signal: AbortSignal,
): Promise<VerifiedSwapOffer> {
  signal.throwIfAborted();
  let file: NoteFile, id: NoteId;
  try {
    file = NoteFile.deserialize(noteBytes);
    id = NoteId.fromHex(originalId);
  } catch {
    throw new PilotError('Supply the original swap note file and offer ID.');
  }
  const noteId = id.toString();
  const full = file.note();
  const details = full ?? file.noteDetails();
  if (!details) throw new PilotError('This file has no swap offer details.');
  const terms = readTerms(details);
  if (full) {
    const metadata = full.metadata();
    if (full.id().toString() !== noteId || metadata.noteType() !== NoteType.Private ||
        metadata.tag().asU32() !== terms.tag || full.attachments().length) {
      throw new PilotError('The offer ID or metadata differs from this private SWAP.');
    }
    expectedPayback(terms, metadata.sender(), accountId);
  } else {
    // A bare NoteDetails file can have a zero sync hint. Only the canonical header authenticates its tag.
    const hint = file.noteTag()?.asU32();
    if (hint && hint !== terms.tag) throw new PilotError('The file tag differs from the swap asset pair.');
  }
  const { pay, receive } = terms;
  const disclosure: SwapFillDisclosure = {
    action: 'swap-fill', accountId, noteId, pay, receive,
    guardian: { url: network.guardianUrl, receives: 'full-input-note' },
    rpc: { url: network.rpcUrl, receives: 'sync-queries-and-proven-transaction', noteLookup: 'input-note-id' },
    prover: { url: network.proverUrl, receives: 'transaction-witness' }, validators: { receives: 'transaction-inputs' },
  };
  if (typeof confirmDisclosure !== 'function' || await whileActive(signal, () => confirmDisclosure(disclosure, signal)) !== true) {
    throw new PilotError('Permission is required before sharing the private swap offer.');
  }
  signal.throwIfAborted();
  const [fetched] = await rpc.getNotesById([id]);
  signal.throwIfAborted();
  if (!fetched) throw new PilotError('This swap offer has not been included on Miden Testnet yet.');
  const metadata = fetched.metadata;
  if (fetched.noteId.toString() !== noteId || metadata.noteType() !== NoteType.Private ||
      metadata.tag().asU32() !== terms.tag || fetched.attachments.length) {
    throw new PilotError('The on-chain offer differs from the selected private SWAP.');
  }
  const note = new Note(details.assets(), metadata, details.recipient());
  if (note.id().toString() !== noteId) throw new PilotError('The swap file does not match the on-chain commitment.');
  const maker = metadata.sender();
  const paybackNoteId = expectedPayback(terms, maker, accountId);
  const proof = fetched.inclusionProof;
  const location = proof.location();
  const inclusion = { block: location.blockNum(), index: location.blockNoteTreeIndex() };
  const header = await rpc.getBlockHeaderByNumber(inclusion.block);
  signal.throwIfAborted();
  if (header.blockNum() !== inclusion.block ||
      !proof.notePath().verify(BigInt(inclusion.index), Word.fromHex(noteId), header.noteRoot())) {
    throw new PilotError('The swap offer has no matching proof in its Miden block.');
  }
  const imported = await storeAuthenticatedNote(client, note, proof, signal);
  if (imported.status === 'consumed') throw new PilotError('This swap offer has already been filled.');
  return { noteId, makerId: maker.toString(), pay, receive, paybackNoteId, inclusion };
}

/** The independently reconstructed return ID commits to the target, asset, metadata and empty attachments. */
export function reviewSwapEffects(summary: TransactionSummary, accountId: string, feeFaucetId: string, offer: VerifiedSwapOffer): bigint {
  return reviewFungibleEffects(summary, {
    accountId, feeFaucetId, inputId: offer.noteId, outputId: offer.paybackNoteId, inclusion: offer.inclusion,
    changes: [[offer.receive.faucetId, offer.receive.amount], [offer.pay.faucetId, -offer.pay.amount]],
  });
}
