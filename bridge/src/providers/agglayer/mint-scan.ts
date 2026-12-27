import { concatHex, encodePacked, keccak256, toHex, type Address, type Hex } from 'viem';
import type { RpcClient } from '@miden-sdk/miden-sdk';
import { BridgeError } from '../../core/errors.ts';
import { handles } from '../../miden/handles.ts';
import { littleEndianWords, publicMintNote } from '../../miden/mint-note.ts';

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

type ScanRpc = Pick<RpcClient, 'syncNotes' | 'getNotesById' | 'getNullifierCommitHeight'>;
type Keep = ReturnType<typeof handles>['keep'];
type Claim = { block: number; nullifier: string; noteId: Hex };

/** A normal check advances one complete window. Once a CLAIM is pending,
 * inspect every later window up to this tip before returning its checkpoint. */
export async function scanAgglayerWindows(
  rpc: ScanRpc, exit: AgglayerExit, from: number, tip: number, signal: AbortSignal,
): Promise<AgglayerScan> {
  signal.throwIfAborted();
  if (from > tip) return { from };
  const sdk = await import('@miden-sdk/miden-sdk');

  // A dense range can exceed the SDK's pagination limit. Split only that
  // range and release its native handles before reading either half.
  async function list(first: number, last: number) {
    signal.throwIfAborted();
    const { keep, close } = handles();
    try {
      const bridge = keep(sdk.AccountId.fromHex(bridgeId));
      const tags = [new sdk.NoteTag(0), sdk.NoteTag.withAccountTarget(bridge)];
      const scan = keep(await rpc.syncNotes(first, last, tags));
      signal.throwIfAborted();
      const notes = scan.notes().map(keep);
      if (first < last && (notes.length > 2048 || scan.blockTo() < last)) return;
      if (scan.blockTo() !== last) throw new BridgeError('Incomplete Agglayer claim scan.');
      const blocks = new Map<string, number>();
      for (const note of notes) {
        if (note.noteType() !== sdk.NoteType.Public) continue;
        const id = keep(note.noteId()).toString();
        const block = keep(keep(note.inclusionProof()).location()).blockNum();
        if (blocks.has(id) || !Number.isInteger(block) || block < first || block > last) {
          throw new BridgeError('Invalid Agglayer claim listing.');
        }
        blocks.set(id, block);
      }
      return blocks;
    } catch (error) {
      signal.throwIfAborted();
      if (first < last && String(error).includes('rpc pagination error')) return;
      throw error;
    } finally { close(); }
  }

  // Verify every response row before examining any scripts. A returned
  // header cannot stand in for a different, private or omitted body.
  async function readPublic(ids: string[], keep: Keep) {
    signal.throwIfAborted();
    const expected = new Set(ids);
    const rows = (await rpc.getNotesById(ids.map(id => sdk.NoteId.fromHex(id)))).map(keep);
    signal.throwIfAborted();
    return rows.map(row => {
      const id = keep(row.noteId).toString();
      if (!expected.delete(id) || row.noteType !== sdk.NoteType.Public) throw new BridgeError('Unexpected Agglayer note.');
      const note = row.note;
      if (!note || keep(keep(note).id()).toString() !== id || keep(note.metadata()).noteType() !== sdk.NoteType.Public) {
        throw new BridgeError('Invalid public Agglayer note.');
      }
      const block = keep(keep(row.inclusionProof).location()).blockNum();
      return { id, note, block };
    });
  }

  async function claims(first: number, last: number): Promise<Claim[]> {
    const blocks = await list(first, last);
    if (!blocks) {
      const middle = Math.floor((first + last) / 2);
      return [...await claims(first, middle), ...await claims(middle + 1, last)];
    }
    const ids = [...blocks.keys()];
    const matches: Claim[] = [];
    for (let i = 0; i < ids.length; i += 64) {
      const { keep, close } = handles();
      try {
        const batch = ids.slice(i, i + 64);
        const rows = await readPublic(batch, keep);
        if (rows.length !== batch.length) throw new BridgeError('Miden has not returned every Agglayer note yet.');
        for (const { id, note, block } of rows) {
          if (blocks.get(id) !== block) throw new BridgeError('Agglayer note inclusion block changed.');
          if (keep(keep(note.script()).root()).toHex() !== claimScript) continue;
          const storage = keep(keep(note.recipient()).storage());
          const noteId = await agglayerMint(exit, storage.items().map(keep).map(felt => felt.asInt()));
          if (noteId) matches.push({ block, noteId, nullifier: keep(note.nullifier()).toHex() });
        }
      } finally { close(); }
    }
    return matches;
  }

  let pending: number | undefined;
  for (let first = from; first <= tip; first += 1000) {
    const last = Math.min(tip, first + 999);
    const matches = await claims(first, last);
    signal.throwIfAborted();
    for (const { block, noteId, nullifier } of matches) {
      pending = Math.min(pending ?? block, block);
      const { keep, close } = handles();
      try {
        const consumed = await rpc.getNullifierCommitHeight(keep(sdk.Word.fromHex(nullifier)), block);
        signal.throwIfAborted();
        if (consumed === undefined || consumed > tip) continue;
        if (!Number.isInteger(consumed) || consumed < block) throw new BridgeError('Invalid Agglayer claim consumption block.');
        const [mint] = await readPublic([noteId], keep);
        if (mint && Number.isInteger(mint.block) && mint.block >= consumed && mint.block <= tip) {
          return { from, noteId, block: mint.block };
        }
      } finally { close(); }
    }
    if (pending === undefined) return { from: Math.min(last + 1, 0xffffffff) };
  }
  return { from: pending ?? from };
}

export async function scanAgglayer(url: string, exit: AgglayerExit, from: number, signal: AbortSignal): Promise<AgglayerScan> {
  signal.throwIfAborted();
  const { RpcClient, Endpoint } = await import('@miden-sdk/miden-sdk');
  const { keep, close } = handles();
  try {
    const rpc = keep(new RpcClient(new Endpoint(url)));
    const tip = keep(await rpc.getBlockHeaderByNumber()).blockNum();
    return await scanAgglayerWindows(rpc, exit, from, tip, signal);
  } finally { close(); }
}
