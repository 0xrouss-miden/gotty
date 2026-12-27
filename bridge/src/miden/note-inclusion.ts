import type { Hex } from 'viem';
import { BridgeError } from '../core/errors.ts';
import { handles } from './handles.ts';

export async function validateRecipient(id: Hex) {
  const { AccountId } = await import('@miden-sdk/miden-sdk');
  try { AccountId.fromHex(id).free?.(); }
  catch { throw new BridgeError('Invalid Miden account ID.'); }
}

export async function readNoteBlock(noteId: Hex, rpcUrl: string) {
  const { Endpoint, NoteId, RpcClient } = await import('@miden-sdk/miden-sdk');
  const { keep, close } = handles();
  try {
    const rpc = keep(new RpcClient(new Endpoint(rpcUrl)));
    const notes = await rpc.getNotesById([NoteId.fromHex(noteId)]);
    const note = notes.map(keep).find(item => keep(item.noteId).toString() === noteId);
    if (note) return keep(keep(note.inclusionProof).location()).blockNum();
  } finally { close(); }
}
