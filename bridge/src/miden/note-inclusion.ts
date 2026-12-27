import type { RpcClient } from '@miden-sdk/miden-sdk';
import type { Hex } from 'viem';
import { BridgeError } from '../core/errors.ts';
import { handles } from './handles.ts';

export async function validateRecipient(id: Hex) {
  const { AccountId } = await import('@miden-sdk/miden-sdk');
  try { AccountId.fromHex(id).free?.(); }
  catch { throw new BridgeError('Invalid Miden account ID.'); }
}

type NoteReader = Pick<RpcClient, 'getNotesById'>;
type Keep = ReturnType<typeof handles>['keep'];

// A missing result is pending. Every returned row must identify exactly one
// requested public note, including its body, before its block can be used.
export async function readPublicNotes(rpc: NoteReader, ids: string[], signal: AbortSignal, keep: Keep) {
  const { NoteId, NoteType } = await import('@miden-sdk/miden-sdk');
  signal.throwIfAborted();
  const expected = new Set(ids);
  // The SDK takes ownership of the IDs. The caller owns the returned notes.
  const rows = (await rpc.getNotesById(ids.map(id => NoteId.fromHex(id)))).map(keep);
  signal.throwIfAborted();
  return rows.map(row => {
    const id = keep(row.noteId).toString();
    if (!expected.delete(id) || row.noteType !== NoteType.Public) throw new BridgeError('Unexpected public Miden note.');
    const note = row.note;
    if (!note || keep(keep(note).id()).toString() !== id || keep(note.metadata()).noteType() !== NoteType.Public) {
      throw new BridgeError('Invalid public Miden note.');
    }
    const block = keep(keep(row.inclusionProof).location()).blockNum();
    return { id, note, block };
  });
}

export async function readNoteBlock(noteId: Hex, rpcUrl: string, signal: AbortSignal) {
  const { Endpoint, RpcClient } = await import('@miden-sdk/miden-sdk');
  signal.throwIfAborted();
  const { keep, close } = handles();
  try {
    const rpc = keep(new RpcClient(new Endpoint(rpcUrl)));
    const [row] = await readPublicNotes(rpc, [noteId], signal, keep);
    return row?.block;
  } finally { close(); }
}
