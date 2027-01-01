import {
  AccountId, buildSwapTag, Felt, FeltArray, FungibleAsset, Note, NoteAssets, NoteFile,
  NoteId, NoteMetadata, NoteRecipient, NoteScript, NoteStorage, NoteTag, NoteType, Word,
  type MidenClient, type NoteDetails, type RpcClient, type TransactionSummary,
} from '@miden-sdk/miden-sdk';
import { matchesSerializedBytes, nativeHandleScope, noteAssetCount, withNativeHandles, type OwnNativeHandle as Own } from '../native-handles.ts';
import { GOLDILOCKS_MODULUS } from '../notes/serial.ts';
import { whileActive } from '../../lifetime.ts';
import { recordScope } from '../deployment.ts';
import { checkIssuer } from '../asset-metadata.ts';
import type { MidenNetworkName } from '../deployment.ts';
import { validateAmount } from '../amount.ts';
import { PilotError } from '../errors.ts';
import { reviewFungibleEffects } from '../transactions/vault-effects.ts';
import { storeAuthenticatedNote, verifyPrivateInclusion } from '../notes/private.ts';
import type { SwapAsset, SwapFillDisclosure, SwapFillOptions } from './types.ts';
import type { ProvingMode, ProvingServices } from '../proving/policy.ts';

type SwapTerms = { pay: SwapAsset; receive: SwapAsset };
export type VerifiedSwapOffer = SwapTerms & {
  noteId: string; makerId: string; paybackNoteId: string; inclusion: { block: number; index: number };
};

function swapAsset(asset: FungibleAsset, own: Own): SwapAsset {
  return Object.freeze({ faucetId: own(asset.faucetId()).toString(), amount: validateAmount(asset.amount()) });
}

export function readTerms(details: Note | NoteDetails) {
  return withNativeHandles(own => {
    const recipient = own(details.recipient());
    const slots = own(recipient.storage()).items().map(own).map(item => item.asInt());
    if (own(own(recipient.script()).root()).toHex() !== own(own(NoteScript.swap()).root()).toHex() || slots.length !== 16 ||
        slots[12] !== BigInt(NoteType.Private) || slots[14] !== 0n || slots[15] !== 0n) {
      throw new PilotError('Choose a standard SWAP offer with a private return note.');
    }
    const assets = own(details.assets());
    const [offered] = assets.fungibleAssets().map(own);
    if (!offered || noteAssetCount(assets) !== 1) throw new PilotError('The swap must offer exactly one fungible asset.');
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

export function swapPaybackRecipient(offerSerial: BigUint64Array, maker: AccountId): NoteRecipient {
  const serial = offerSerial.slice();
  // miden-standards 0.19.0 derives the return serial by incrementing the first Goldilocks element.
  serial[0] = (serial[0] + 1n) % GOLDILOCKS_MODULUS;
  return withNativeHandles(own => new NoteRecipient(own(new Word(serial)), own(NoteScript.p2id()),
    own(new NoteStorage(new FeltArray([maker.suffix(), maker.prefix(), new Felt(0n), new Felt(0n)])))));
}

export function expectedPayback(terms: ReturnType<typeof readTerms>, maker: AccountId, takerId: string): string {
  return withNativeHandles(own => {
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

export const isNoteId = (id: unknown): id is string => typeof id === 'string' && id.length === 66 && /^0x[0-9a-f]{64}$/i.test(id);

/** Checkout and direct fills inspect the same canonical file before asking for disclosure. */
export function readSwapOffer(bytes: Uint8Array, originalId: string, takerId: string, own: Own, network: MidenNetworkName) {
  if (!isNoteId(originalId)) throw new PilotError('Supply the original swap note ID.');
  const noteId = originalId.toLowerCase();
  let file: NoteFile;
  try {
    if (own(NoteId.fromHex(noteId)).toString() !== noteId) throw new Error();
    file = own(NoteFile.deserialize(bytes));
  } catch { throw new PilotError('Supply the original swap note file and ID.'); }
  if (!matchesSerializedBytes(file, bytes)) throw new PilotError('The swap file contains data outside its canonical encoding.');
  const full = file.note();
  const details = full ?? file.noteDetails();
  if (!details) throw new PilotError('The swap file has no offer details.');
  const terms = readTerms(own(details));
  checkIssuer(terms.pay.faucetId, network);
  checkIssuer(terms.receive.faucetId, network);
  if (full) {
    const metadata = own(full.metadata());
    if (own(full.id()).toString() !== noteId || metadata.noteType() !== NoteType.Private ||
        own(metadata.tag()).asU32() !== terms.tag || full.attachments().map(own).length) {
      throw new PilotError('The offer ID or metadata differs from this private SWAP.');
    }
    const maker = own(metadata.sender());
    return { file, details, noteId, terms, known: { maker: maker.toString(), payback: expectedPayback(terms, maker, takerId) } };
  }
  // A bare NoteDetails file can have a zero sync hint. Only the canonical header authenticates its tag.
  const tag = file.noteTag();
  const hint = tag && own(tag).asU32();
  if (hint && hint !== terms.tag) throw new PilotError('The file tag differs from the swap asset pair.');
  return { file, details, noteId, terms, known: undefined };
}

/** Decode locally. Look up only the selected ID after consent and authenticate the offer before sharing it with Guardian. */
export async function authenticateSwapOffer<Mode extends ProvingMode>(
  client: MidenClient, rpc: Pick<RpcClient, 'getNotesById' | 'getBlockHeaderByNumber'>, network: ProvingServices<Mode>,
  accountId: string, { noteBytes, noteId: originalId, confirmDisclosure }: SwapFillOptions<Mode>, signal: AbortSignal,
): Promise<VerifiedSwapOffer> {
  signal.throwIfAborted();
  const scope = nativeHandleScope(), { own } = scope;
  try {
    const { file, noteId, details, terms } = readSwapOffer(noteBytes, originalId, accountId, own, network.network);
    const { pay, receive } = terms;
    const disclosure: SwapFillDisclosure<Mode> = {
      ...recordScope(network.network), action: 'swap-fill', accountId, noteId, pay, receive,
      guardian: { url: network.guardianUrl, receives: 'full-input-note' },
      rpc: { url: network.rpcUrl, receives: 'sync-queries-and-proven-transaction', noteLookup: 'input-note-id' },
      prover: { ...network.prover }, validators: { receives: 'transaction-inputs' },
    };
    if (typeof confirmDisclosure !== 'function' || await whileActive(signal, () => confirmDisclosure(disclosure, signal)) !== true) {
      throw new PilotError('Permission is required before sharing the private swap offer.');
    }
    await network.verifyNetwork?.(signal);
    signal.throwIfAborted();
    // The browser RPC takes ownership of all IDs in this array.
    const [fetched, extra] = (await rpc.getNotesById([NoteId.fromHex(noteId)])).map(own);
    signal.throwIfAborted();
    if (!fetched) throw new PilotError('This swap offer has not been included on the selected Miden network yet.');
    const metadata = own(fetched.metadata);
    if (extra || own(fetched.noteId).toString() !== noteId || metadata.noteType() !== NoteType.Private ||
        own(metadata.tag()).asU32() !== terms.tag || fetched.attachments.map(own).length) {
      throw new PilotError('The on-chain offer differs from the selected private SWAP.');
    }
    const note = own(new Note(own(details.assets()), metadata, own(details.recipient())));
    if (own(note.id()).toString() !== noteId) throw new PilotError('The swap file does not match the on-chain commitment.');
    const maker = own(metadata.sender());
    const paybackNoteId = expectedPayback(terms, maker, accountId);
    const proof = own(fetched.inclusionProof);
    const inclusion = await verifyPrivateInclusion(rpc, noteId, proof, file, () => signal.throwIfAborted());
    signal.throwIfAborted();
    const imported = await storeAuthenticatedNote(client, note, proof, signal);
    signal.throwIfAborted();
    if (imported.status === 'consumed') throw new PilotError('This swap offer has already been filled.');
    return { noteId, makerId: maker.toString(), pay, receive, paybackNoteId, inclusion };
  } finally { scope.close(); }
}

/** The independently reconstructed return ID commits to the target, asset, metadata and empty attachments. */
export function reviewSwapEffects(summary: TransactionSummary, accountId: string, feeFaucetId: string, offer: VerifiedSwapOffer): bigint {
  return reviewFungibleEffects(summary, {
    accountId, feeFaucetId, inputId: offer.noteId, outputId: offer.paybackNoteId, inclusion: offer.inclusion,
    changes: [[offer.receive.faucetId, offer.receive.amount], [offer.pay.faucetId, -offer.pay.amount]],
  });
}
