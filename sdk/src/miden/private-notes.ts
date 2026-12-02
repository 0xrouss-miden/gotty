import {
  AccountId, InputNote, InputNoteState, Note, NoteFile, NoteId, NoteMetadata, NoteScript, NoteTag, NoteType, Word,
  type FetchedNote, type MidenClient, type NoteInclusionProof, type RpcClient,
} from '@miden-sdk/miden-sdk';
import { whileActive } from '../lifetime.ts';
import { accountId } from './address.ts';
import { validateAmount } from './amount.ts';
import { PilotError, PrivateClaimUnavailableError } from './errors.ts';
import { matchesNoteFileEncoding, noteHandleScope, withNoteHandles, type OwnNoteHandle } from './note-file.ts';
import type { PrivateClaimDisclosure, PrivateClaimOptions, PrivateNoteImport } from './types.ts';
import type { MidenNetwork } from './wallet.ts';
export type { ConfirmPrivateDisclosure, PrivateNoteDisclosure, PrivateNoteFile, PrivateNoteImport, SavePrivateNoteFile } from './types.ts';

function paymentFile(bytes: Uint8Array, own: OwnNoteHandle) {
  const file = own(NoteFile.deserialize(bytes));
  const full = file.note();
  const details = full ?? file.noteDetails();
  if (!details) throw new PilotError('The file has no private payment details.');
  own(details);
  return { file, full, details };
}

function readPayment(bytes: Uint8Array, expectedNoteId: string, recipientId: string, faucetId: string, amount?: bigint) {
  return withNoteHandles(own => {
    let source: ReturnType<typeof paymentFile>, id: NoteId;
    try {
      source = paymentFile(bytes, own);
      id = own(NoteId.fromHex(expectedNoteId));
    } catch { throw new PilotError('Supply a Miden private note file and its original note ID.'); }
    const noteId = id.toString();
    const { file, full, details } = source;
    if (amount !== undefined && (expectedNoteId.toLowerCase() !== noteId || !matchesNoteFileEncoding(file, bytes))) {
      throw new PilotError('The note ID or file differs from its canonical encoding.');
    }
    const account = own(AccountId.fromHex(recipientId));
    const recipient = own(details.recipient());
    const storage = own(recipient.storage()).items().map(own);
    if (own(own(recipient.script()).root()).toHex() !== own(own(NoteScript.p2id()).root()).toHex() || storage.length !== 4 ||
        storage[0].asInt() !== own(account.suffix()).asInt() || storage[1].asInt() !== own(account.prefix()).asInt()) {
      throw new PilotError('This private P2ID note does not target the selected account.');
    }
    const assets = own(details.assets());
    const [asset, extra] = assets.fungibleAssets().map(own);
    if (!asset || extra || assets.nonFungibleAssets().map(own).length || own(asset.faucetId()).toString() !== faucetId ||
        asset.amount() <= 0n || (amount !== undefined && asset.amount() !== amount)) {
      throw new PilotError('The private payment must contain exactly the expected fungible asset and amount.');
    }
    const tag = own(NoteTag.withAccountTarget(account)).asU32();
    let senderId: string | undefined;
    if (full) {
      const metadata = own(full.metadata());
      if (own(full.id()).toString() !== noteId || metadata.noteType() !== NoteType.Private ||
          own(metadata.tag()).asU32() !== tag || full.attachments().map(own).length) {
        throw new PilotError('The private note ID, tag or metadata does not match the payment.');
      }
      senderId = own(metadata.sender()).toString();
    } else {
      const fileTag = file.noteTag();
      const hint = fileTag ? own(fileTag).asU32() : undefined;
      // The generic Expected export uses a zero hint. The committed note still requires the target tag.
      const unspecifiedHint = hint === undefined || hint === 0;
      if (hint !== tag && (amount === undefined || !unspecifiedHint)) throw new PilotError('The private note tag does not match the payment.');
    }
    return { noteId, recipientId, faucetId, amount: asset.amount(), senderId };
  });
}

export function checkPrivateClaimFileSize(bytes: Uint8Array): void {
  if (!(bytes instanceof Uint8Array) || bytes.length === 0 || bytes.length > 64 * 1024) {
    throw new PilotError('Choose a nonempty private note file of at most 64 KiB.');
  }
}

/** Read one private P2ID locally. An Expected file acquires its sender and canonical ID upon inclusion. */
export function inspectPrivateClaim(bytes: Uint8Array, noteId: string, recipientId: string, faucetId: string, amount: bigint) {
  checkPrivateClaimFileSize(bytes);
  if (typeof noteId !== 'string' || noteId.length !== 66 || !/^0x[0-9a-f]{64}$/i.test(noteId)) {
    throw new PilotError('Supply the original 32-byte private note ID.');
  }
  return Object.freeze(readPayment(bytes, noteId, accountId(recipientId), accountId(faucetId), validateAmount(amount)));
}

function noteFromFile(bytes: Uint8Array, metadata: NoteMetadata, own: OwnNoteHandle) {
  const { file, details } = paymentFile(bytes, own);
  return { file, note: own(new Note(own(details.assets()), metadata, own(details.recipient()))) };
}

/** Rebuild an Expected payout with the creator shown in the host's approval sheet. */
export function matchesExpectedClaimSender(bytes: Uint8Array, noteId: string, recipientId: string, senderId: string): boolean {
  return withNoteHandles(own => {
    const tag = own(NoteTag.withAccountTarget(own(AccountId.fromHex(recipientId))));
    const metadata = own(new NoteMetadata(own(AccountId.fromHex(senderId)), NoteType.Private, tag));
    const { note } = noteFromFile(bytes, metadata, own);
    return own(note.id()).toString() === noteId;
  });
}

function includedNote(bytes: Uint8Array, noteId: string, recipientId: string, fetched: FetchedNote, own: OwnNoteHandle) {
  const metadata = own(fetched.metadata);
  const targetTag = own(NoteTag.withAccountTarget(own(AccountId.fromHex(recipientId)))).asU32();
  if (own(fetched.noteId).toString() !== noteId || metadata.noteType() !== NoteType.Private ||
      own(metadata.tag()).asU32() !== targetTag || fetched.attachments.map(own).length) {
    throw new PilotError('The on-chain note does not match this private payment.');
  }
  const { file, note } = noteFromFile(bytes, metadata, own);
  if (own(note.id()).toString() !== noteId) throw new PilotError('The note file does not match the on-chain commitment.');
  return { note, file };
}

export async function importPrivateP2id(
  client: MidenClient, rpc: Pick<RpcClient, 'getNotesById'>, recipientId: string, faucetId: string,
  bytes: Uint8Array, expectedNoteId: string, signal: AbortSignal,
): Promise<PrivateNoteImport> {
  const { noteId } = readPayment(bytes, expectedNoteId, recipientId, faucetId);
  const scope = noteHandleScope(), { own } = scope;
  try {
    signal.throwIfAborted();
    // The browser RPC takes ownership of the NoteId wrappers in the array.
    const [fetched] = (await rpc.getNotesById([NoteId.fromHex(noteId)])).map(own);
    signal.throwIfAborted();
    if (!fetched) return { noteId, status: 'awaiting-inclusion' };
    const { note } = includedNote(bytes, noteId, recipientId, fetched, own);
    return await storeAuthenticatedNote(client, note, own(fetched.inclusionProof), signal);
  } finally { scope.close(); }
}

type ClaimRpc = Pick<RpcClient, 'getNotesById' | 'getBlockHeaderByNumber' | 'getNullifierCommitHeight'>;
export type VerifiedClaimInput = {
  noteId: string; senderId: string; nullifier: string; inclusion: { block: number; index: number };
};

export async function checkClaimUnspent(rpc: Pick<RpcClient, 'getNullifierCommitHeight'>, input: VerifiedClaimInput, signal: AbortSignal) {
  signal.throwIfAborted();
  const nullifier = Word.fromHex(input.nullifier);
  try {
    const spent = await rpc.getNullifierCommitHeight(nullifier, input.inclusion.block);
    signal.throwIfAborted();
    if (spent != null) throw new PrivateClaimUnavailableError('consumed', input.noteId);
  } finally { nullifier.free?.(); }
}

export async function authenticatePrivateClaim(client: MidenClient, rpc: ClaimRpc, network: MidenNetwork, recipientId: string,
  options: PrivateClaimOptions, signal: AbortSignal): Promise<VerifiedClaimInput> {
  signal.throwIfAborted();
  const { noteBytes, confirmDisclosure } = options;
  const { noteId, faucetId, amount } = inspectPrivateClaim(noteBytes, options.noteId, recipientId, options.faucetId, options.amount);
  const disclosure: PrivateClaimDisclosure = {
    action: 'claim', accountId: recipientId, recipientId, faucetId, amount, noteId,
    guardian: { url: network.guardianUrl, receives: 'full-input-note' },
    rpc: { url: network.rpcUrl, receives: 'sync-queries-and-proven-transaction', noteLookup: 'input-note-id' },
    prover: { url: network.proverUrl, receives: 'transaction-witness' }, validators: { receives: 'transaction-inputs' },
  };
  if (typeof confirmDisclosure !== 'function' || await whileActive(signal, () => confirmDisclosure(disclosure, signal)) !== true) {
    throw new PilotError('Permission is required before looking up this private note.');
  }
  signal.throwIfAborted();
  const scope = noteHandleScope(), { own } = scope;
  try {
    const [fetched, extra] = (await rpc.getNotesById([NoteId.fromHex(noteId)])).map(own);
    signal.throwIfAborted();
    if (!fetched) throw new PrivateClaimUnavailableError('awaiting-inclusion', noteId);
    if (extra) throw new PilotError('Miden returned multiple notes for the private payment.');
    const { note, file } = includedNote(noteBytes, noteId, recipientId, fetched, own);
    const proof = own(fetched.inclusionProof);
    const location = own(proof.location());
    const inclusion = { block: location.blockNum(), index: location.blockNoteTreeIndex() };
    const header = own(await rpc.getBlockHeaderByNumber(inclusion.block));
    signal.throwIfAborted();
    const root = own(header.noteRoot()), leaf = own(Word.fromHex(noteId));
    if (header.blockNum() !== inclusion.block || !own(proof.notePath()).verify(BigInt(inclusion.index), leaf, root)) {
      throw new PilotError('The private note has no inclusion proof in its Miden block.');
    }
    const supplied = file.inclusionProof();
    if (supplied) {
      const position = own(own(supplied).location());
      if (position.blockNum() !== inclusion.block || position.blockNoteTreeIndex() !== inclusion.index ||
          !own(supplied.notePath()).verify(BigInt(inclusion.index), leaf, root)) {
        throw new PilotError('The file’s inclusion proof differs from the committed private note.');
      }
    }
    const input = { noteId, senderId: own(own(note.metadata()).sender()).toString(), nullifier: own(note.nullifier()).toHex(), inclusion };
    await checkClaimUnspent(rpc, input, signal);
    const imported = await storeAuthenticatedNote(client, note, proof, signal);
    signal.throwIfAborted();
    if (imported.status === 'consumed') throw new PrivateClaimUnavailableError('consumed', noteId);
    return input;
  } finally { scope.close(); }
}

/** Import using the on-chain inclusion proof and check the local client's resulting state. */
export async function storeAuthenticatedNote(
  client: MidenClient, note: Note, proof: NoteInclusionProof, signal: AbortSignal,
): Promise<PrivateNoteImport> {
  const scope = noteHandleScope(), { own } = scope;
  try {
    const noteId = own(note.id()).toString();
    signal.throwIfAborted();
    await client.syncChain();
    signal.throwIfAborted();
    const previous = await client.notes.get(noteId);
    if (previous) own(previous);
    signal.throwIfAborted();
    if (!previous?.isAuthenticated() && !previous?.isConsumed()) {
      // notes.import takes the NoteFile by value in the browser SDK.
      const file = NoteFile.fromInputNote(own(InputNote.authenticated(note, proof)));
      const imported = await client.notes.import(file);
      signal.throwIfAborted();
      if (imported !== noteId) throw new PilotError('Miden imported a different note ID.');
      await client.syncChain();
      signal.throwIfAborted();
    }
    const record = await client.notes.get(noteId);
    if (record) own(record);
    signal.throwIfAborted();
    if (record?.isConsumed()) return { noteId, status: 'consumed' };
    if (!record?.isAuthenticated() || record.isInclusionPending() || record.state() === InputNoteState.Invalid) {
      throw new PilotError('Miden could not authenticate this note. Retry with the original file and note ID.');
    }
    return { noteId, status: 'imported' };
  } finally { scope.close(); }
}
