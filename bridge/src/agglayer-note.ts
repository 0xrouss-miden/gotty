import { concatHex, encodePacked, keccak256, toHex, type Address, type Hex } from 'viem';
import { BridgeError } from './arc.ts';
import { handles, littleEndianWords, publicMintNote, readNoteBlock } from './delivery.ts';

// miden-agglayer 0.17.1 ClaimNoteStorage, ProofData and LeafData.
export const agglayerNetwork = 73;
const bridgeId = '0x187cabbc404359d16be94954ca9879';
const claimScript = '0x62bc24169c05ecd31d8ec35d2ce18a3e46af1b0b034cbdfceddbe3ae78742188';
export interface AgglayerExit {
  token: Address;
  amount: bigint;
  destination: Address;
  metadata: Hex;
  count: number;
  recipient: Hex;
  faucetId: Hex;
  output: bigint;
}
export type AgglayerScan = { from: number; noteId?: Hex; block?: number };

function contains(items: bigint[], offset: number, expected: bigint[]) {
  return expected.every((value, i) => value === items[offset + i]);
}

/** A deposit's local exit index, whole leaf and path determine the payout
 * serial. The indexer readiness flag alone cannot identify a user's note. */
export async function agglayerMint(exit: AgglayerExit, items: bigint[]) {
  if (items.length !== 569 || items.slice(0, 536).some(item => item < 0n || item > 0xffffffffn)) return;
  const { token, amount, destination, count, metadata, output } = exit;
  const index = (1n << 64n) + BigInt(count);
  if (!contains(items, 512, littleEndianWords(toHex(index, { size: 32 })))) return;
  const leaf = encodePacked(['uint8', 'uint32', 'address', 'uint32', 'address', 'uint256', 'bytes32'],
    [0, 0, token, agglayerNetwork, destination, amount, keccak256(metadata)]);
  // CLAIM represents the one-byte leaf type as a full field element.
  if (!contains(items, 536, [0n, ...littleEndianWords(`0x${leaf.slice(4)}`), 0n, 0n, 0n, output])) return;
  let root = keccak256(leaf);
  const buffer = new DataView(new ArrayBuffer(32));
  for (let depth = 0; depth < 32; depth++) {
    for (let i = 0; i < 8; i++) buffer.setUint32(i * 4, Number(items[depth * 8 + i]), true);
    const sibling = toHex(new Uint8Array(buffer.buffer));
    root = keccak256(concatHex((count >>> depth) & 1 ? [sibling, root] : [root, sibling]));
  }
  if (!contains(items, 520, littleEndianWords(root))) return;
  return publicMintNote(exit.faucetId, exit.recipient, output, items.slice(0, 536));
}

export async function midenHeight(url: string) {
  const { Endpoint, RpcClient } = await import('@miden-sdk/miden-sdk');
  const { keep, close } = handles();
  try {
    const rpc = keep(new RpcClient(new Endpoint(url)));
    return keep(await rpc.getBlockHeaderByNumber()).blockNum();
  } finally { close(); }
}

/** Scan from the Miden checkpoint taken before L1 submission. Only advance
 * past a complete window. Keep a matching CLAIM in scope until the mint lands. */
export async function scanAgglayer(url: string, exit: AgglayerExit, from: number, signal: AbortSignal): Promise<AgglayerScan> {
  const sdk = await import('@miden-sdk/miden-sdk');
  const { keep, close } = handles();
  try {
    const rpc = keep(new sdk.RpcClient(new sdk.Endpoint(url)));
    const tip = keep(await rpc.getBlockHeaderByNumber()).blockNum();
    if (from > tip) return { from };
    signal.throwIfAborted();
    const bridge = keep(sdk.AccountId.fromHex(bridgeId));
    const end = Math.min(tip, from + 999);
    const scan = keep(await rpc.syncNotes(from, end, [new sdk.NoteTag(0), sdk.NoteTag.withAccountTarget(bridge)]));
    const notes = scan.notes().map(keep);
    if (scan.blockTo() !== end || notes.length > 2048) throw new BridgeError('Incomplete Agglayer claim scan.');
    let pending = false;
    for (let i = 0; i < notes.length; i += 64) {
      signal.throwIfAborted();
      const ids = notes.slice(i, i + 64).map(note => note.noteId());
      const expected = new Set(ids.map(id => id.toString()));
      const fetched = (await rpc.getNotesById(ids)).map(keep);
      for (const row of fetched) {
        expected.delete(keep(row.noteId).toString());
        const note = row.note;
        if (!note || keep(keep(keep(note).script()).root()).toHex() !== claimScript) continue;
        const storage = keep(keep(note.recipient()).storage());
        const items = storage.items().map(keep).map(felt => felt.asInt());
        const noteId = await agglayerMint(exit, items);
        if (!noteId) continue;
        pending = true;
        signal.throwIfAborted();
        const height = keep(keep(row.inclusionProof).location()).blockNum();
        const consumed = await rpc.getNullifierCommitHeight(note.nullifier(), height);
        if (consumed === undefined) continue;
        const block = await readNoteBlock(noteId, url);
        if (block !== undefined && block >= consumed) return { from, noteId, block };
      }
      if (expected.size) throw new BridgeError('Miden has not returned every Agglayer note yet.');
    }
    return { from: pending ? from : end + 1 };
  } finally { close(); }
}
