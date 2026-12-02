import {
  AccountId, InputNote, InputNoteState, Note, NoteFile, NoteId, NoteScript, NoteTag, NoteType,
  type MidenClient, type NoteInclusionProof, type RpcClient,
} from '@miden-sdk/miden-sdk';
import { PilotError } from './errors.ts';

import type { PrivateNoteImport } from './types.ts';
export type { ConfirmPrivateDisclosure, PrivateNoteDisclosure, PrivateNoteFile, PrivateNoteImport, SavePrivateNoteFile } from './types.ts';

export async function importPrivateP2id(
  client: MidenClient, rpc: Pick<RpcClient, 'getNotesById'>, recipientId: string, faucetId: string,
  bytes: Uint8Array, expectedNoteId: string, signal: AbortSignal,
): Promise<PrivateNoteImport> {
  const account = AccountId.fromHex(recipientId);
  let file: NoteFile, id: NoteId;
  try {
    file = NoteFile.deserialize(bytes);
    id = NoteId.fromHex(expectedNoteId);
  } catch {
    throw new PilotError('Supply a Miden note file and its original note ID.');
  }
  const noteId = id.toString();
  const full = file.note();
  const details = full ?? file.noteDetails();
  if (!details) throw new PilotError('The file has no private payment details.');
  const recipient = details.recipient();
  const storage = recipient.storage().items();
  if (recipient.script().root().toHex() !== NoteScript.p2id().root().toHex() || storage.length !== 4 ||
      storage[0].asInt() !== account.suffix().asInt() || storage[1].asInt() !== account.prefix().asInt()) {
    throw new PilotError('This private P2ID note does not target the selected account.');
  }
  const assets = details.assets();
  const [asset, extra] = assets.fungibleAssets();
  if (!asset || extra || assets.nonFungibleAssets().length || asset.faucetId().toString() !== faucetId || asset.amount() <= 0n) {
    throw new PilotError('The file must contain one supported fungible asset.');
  }
  const tag = NoteTag.withAccountTarget(account).asU32();
  if ((full && (full.id().toString() !== noteId || full.metadata().noteType() !== NoteType.Private || full.attachments().length)) ||
      (full?.metadata().tag() ?? file.noteTag())?.asU32() !== tag) {
    throw new PilotError('The private note ID, tag or metadata does not match the payment.');
  }

  // Pre-inclusion files carry only details and a tag. Their import identifier is not the canonical note ID.
  const [fetched] = await rpc.getNotesById([id]);
  signal.throwIfAborted();
  if (!fetched) return { noteId, status: 'awaiting-inclusion' };
  const metadata = fetched.metadata;
  if (fetched.noteId.toString() !== noteId || metadata.noteType() !== NoteType.Private ||
      metadata.tag().asU32() !== tag || fetched.attachments.length) {
    throw new PilotError('The on-chain note does not match this private payment.');
  }
  const note = new Note(assets, metadata, recipient);
  if (note.id().toString() !== noteId) throw new PilotError('The note file does not match the on-chain commitment.');

  return storeAuthenticatedNote(client, note, fetched.inclusionProof, signal);
}

/** Import using the on-chain inclusion proof and check the local client's resulting state. */
export async function storeAuthenticatedNote(
  client: MidenClient, note: Note, proof: NoteInclusionProof, signal: AbortSignal,
): Promise<PrivateNoteImport> {
  const noteId = note.id().toString();
  signal.throwIfAborted();
  await client.syncChain();
  signal.throwIfAborted();
  const previous = await client.notes.get(noteId);
  signal.throwIfAborted();
  if (!previous?.isAuthenticated() && !previous?.isConsumed()) {
    const imported = await client.notes.import(NoteFile.fromInputNote(InputNote.authenticated(note, proof)));
    if (imported !== noteId) throw new PilotError('Miden imported a different note ID.');
    signal.throwIfAborted();
    await client.syncChain();
    signal.throwIfAborted();
  }
  const record = await client.notes.get(noteId);
  signal.throwIfAborted();
  if (record?.isConsumed()) return { noteId, status: 'consumed' };
  if (!record?.isAuthenticated() || record.isInclusionPending() || record.state() === InputNoteState.Invalid) {
    throw new PilotError('Miden could not authenticate this note. Retry with the original file and note ID.');
  }
  return { noteId, status: 'imported' };
}
