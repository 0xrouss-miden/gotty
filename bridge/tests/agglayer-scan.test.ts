import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AccountId, ClaimLeafData, ClaimProofData, EthAddress, FeltArray, FetchedNote, FungibleAsset,
  Note, NoteAssets, NoteAttachment, NoteInclusionProof, NoteMetadata, NoteRecipient, NoteTag, NoteType,
  Poseidon2, type NoteSyncInfo, type RpcClient,
} from '@miden-sdk/miden-sdk';
import { concatHex, encodePacked, keccak256, pad, toHex, zeroAddress, zeroHash } from 'viem';
import { scanAgglayerWindows } from '../src/providers/agglayer/mint-scan.ts';
import type { AgglayerExit } from '../src/providers/agglayer/provider.ts';
import { recipient } from './arc-fixture.ts';

const exit: AgglayerExit = {
  token: zeroAddress, destination: '0x000000004e6fb40fd2f6a55140df2c42dfb5b700', count: 0x8001_0001, recipient, metadata: '0x',
  amount: 10n ** 18n, output: 100_000_000n, faucetId: '0x7c6d1dc7fb7045913d524bbef017f5',
};
const first = 100;
const tip = first + 2_500;

// Real SDK CLAIMs for the same exit with different proof data and payout IDs.
// Only the network reads and inclusion locations below are simulated.
function transfer(rollup: number) {
  const account = AccountId.fromHex(recipient);
  const path = Array<string>(32).fill(zeroHash);
  const leaf = encodePacked(['uint8', 'uint32', 'address', 'uint32', 'address', 'uint256', 'bytes32'],
    [0, 0, exit.token, 73, exit.destination, exit.amount, keccak256(exit.metadata)]);
  let root = keccak256(leaf);
  // This deposit is the right child at the first, middle and highest bits
  // of the 32-bit exit index. Keep the fixture independent of the scanner.
  for (let i = 0; i < 32; i++) {
    const right = i === 0 || i === 16 || i === 31;
    root = keccak256(concatHex(right ? [zeroHash, root] : [root, zeroHash]));
  }
  const index = (1n << 64n) + BigInt(exit.count);
  const proof = new ClaimProofData(path, path, pad(toHex(index)), root, pad(toHex(rollup)));
  const terms = new ClaimLeafData(0, EthAddress.fromHex(exit.token), 73, EthAddress.fromHex(exit.destination),
    String(exit.amount), keccak256(exit.metadata));
  const claim = Note.createClaimNote(proof, terms, 10, AccountId.fromHex('0x187cabbc404359d16be94954ca9879'), account);
  const limbs = new FeltArray();
  for (const felt of claim.recipient().storage().items().slice(0, 536)) limbs.push(felt);
  const issuer = AccountId.fromHex(exit.faucetId);
  const assets = new NoteAssets();
  assets.push(new FungibleAsset(issuer, exit.output));
  const template = Note.createP2IDNote(issuer, account, assets, NoteType.Public, new NoteAttachment());
  const target = new NoteRecipient(Poseidon2.hashElements(limbs), template.script(), template.recipient().storage());
  const mint = new Note(assets, new NoteMetadata(issuer, NoteType.Public, NoteTag.withAccountTarget(account)), target);
  return { claim, mint };
}

const early = transfer(1);
const later = transfer(2);
const success = { from: first, noteId: later.mint.id().toString(), block: first + 1502 };
const privateHeader = { noteType: () => NoteType.Private };
function header(note: Note, block: number) {
  return { noteType: () => NoteType.Public, noteId: () => note.id(), inclusionProof: () => NoteInclusionProof.mockAtBlock(block) };
}
function fetched(note: Note, block: number, body = note) {
  return new FetchedNote(note.id(), note.metadata(), NoteInclusionProof.mockAtBlock(block), body);
}

function fixture(expected = exit) {
  const windows: number[][] = [];
  const requests: string[][] = [];
  const controller = new AbortController();
  const state = {
    listings: [{ note: early.claim, block: first + 17 }, { note: later.claim, block: first + 1500 }],
    consumed: new Map([[later.claim.nullifier().toHex(), first + 1501]]),
    mint: [fetched(later.mint, success.block)],
    changeRows: (rows: FetchedNote[]) => rows,
    extraHeaders: (_from: number, _to: number) => [privateHeader],
  };
  const rpc: Pick<RpcClient, 'syncNotes' | 'getNotesById' | 'getNullifierCommitHeight'> = {
    async syncNotes(from, to) {
      windows.push([from, to]);
      const rows = state.listings.filter(row => row.block >= from && row.block <= to);
      const extras = state.extraHeaders(from, to);
      return { notes: () => [...extras, ...rows.map(row => header(row.note, row.block))], blockTo: () => to } as unknown as NoteSyncInfo;
    },
    async getNotesById(ids) {
      const keys = ids.map(id => id.toString());
      requests.push(keys);
      if (keys.includes(success.noteId)) return state.mint;
      const rows = state.listings.filter(row => keys.includes(row.note.id().toString()));
      return state.changeRows(rows.map(row => fetched(row.note, row.block)));
    },
    async getNullifierCommitHeight(nullifier) {
      return state.consumed.get(nullifier.toHex());
    },
  };
  const scan = (from = first, to = tip) => scanAgglayerWindows(rpc, expected, from, to, controller.signal);
  return { scan, state, windows, controller, requests };
}

test('an unconsumed match cannot hide a successful claim 1,500 blocks later', async () => {
  const { scan, windows, requests } = fixture();
  assert.deepEqual(await scan(), success);
  assert.deepEqual(windows, [[100, 1099], [1100, 2099]]);
  assert.deepEqual(requests, [[early.claim.id().toString()], [later.claim.id().toString()], [success.noteId]]);
});

test('a different exit index cannot claim the same Agglayer payout', async () => {
  for (const count of [0, exit.count - 1, exit.count - 2 ** 31]) {
    const { scan, requests } = fixture({ ...exit, count });
    assert.deepEqual(await scan(), { from: first + 1000 });
    assert.deepEqual(requests, [[early.claim.id().toString()]]);
  }
});

test('with no confirmed mint the cursor keeps the earliest pending height after scanning through the tip', async () => {
  const { scan, state, windows } = fixture();
  state.mint = [];
  assert.deepEqual(await scan(), { from: first + 17 });
  assert.deepEqual(windows, [[100, 1099], [1100, 2099], [2100, tip]]);
  state.mint = [fetched(later.mint, success.block)];
  assert.deepEqual(await scan(first + 17), { ...success, from: first + 17 });
});

test('normal windows skip private notes, advance once and never reread checked history', async () => {
  const { scan, state, windows, requests } = fixture();
  state.listings = [{ note: early.mint, block: first + 1 }];
  const next = await scan();
  assert.deepEqual(next, { from: first + 1000 });
  assert.deepEqual(await scan(next.from, first + 1001), { from: first + 1002 });
  assert.deepEqual(await scan(tip + 1), { from: tip + 1 });
  assert.deepEqual(requests, [[early.mint.id().toString()]]);
  assert.deepEqual(windows, [[100, 1099], [1100, 1101]]);
});

test('oversized and pagination-limited windows subdivide without skipping a block', async () => {
  const { scan, state, windows } = fixture();
  state.extraHeaders = (from, to) => {
    if (from === first && to === first + 999) throw new Error('rpc pagination error');
    if (from === first && to === first + 499) return Array(2049).fill(privateHeader);
    return [];
  };
  assert.deepEqual(await scan(), success);
  assert.deepEqual(windows, [[100, 1099], [100, 599], [100, 349], [350, 599], [600, 1099], [1100, 2099]]);
  state.extraHeaders = () => Array(2049).fill(privateHeader);
  assert.deepEqual(await scan(first, first), { from: first + 1 });
});

test('a complete, unique public batch is required before accepting any matching CLAIM', async () => {
  const cases: [(rows: FetchedNote[]) => FetchedNote[], RegExp][] = [
    [rows => rows.slice(0, 1), /every Agglayer note/],
    [rows => [rows[0], rows[0]], /Unexpected public Miden note/],
    [rows => [rows[0], fetched(early.mint, first + 1510)], /Unexpected public Miden note/],
    [rows => [rows[0], fetched(early.claim, first + 1510, later.claim)], /Invalid public Miden note/],
    [rows => [rows[0], fetched(early.claim, first + 1550)], /inclusion block changed/],
  ];
  for (const [change, reason] of cases) {
    const { state, scan } = fixture();
    state.listings = [state.listings[1], { note: early.claim, block: first + 1510 }];
    state.changeRows = change;
    await assert.rejects(scan(first + 1000), reason);
  }
  const { state, scan } = fixture();
  state.listings.push(state.listings[0]);
  await assert.rejects(scan(), /listing/);
});

test('a mismatched, duplicate, premature or missing payout never proves delivery', async () => {
  const { scan, state } = fixture();
  state.mint = [fetched(early.mint, success.block)];
  await assert.rejects(scan(), /Unexpected/);
  state.mint = [fetched(later.mint, success.block), fetched(later.mint, success.block)];
  await assert.rejects(scan(), /Unexpected/);
  state.mint = [fetched(later.mint, success.block, early.mint)];
  await assert.rejects(scan(), /Invalid public/);
  state.mint = [fetched(later.mint, first + 1500)];
  assert.deepEqual(await scan(), { from: first + 17 });
  state.mint = [];
  assert.deepEqual(await scan(), { from: first + 17 });
});

test('abort during a scan stops before reading any more notes or advancing the cursor', async () => {
  const { scan, state, controller, windows, requests } = fixture();
  state.extraHeaders = () => { controller.abort(); return []; };
  await assert.rejects(scan(), { name: 'AbortError' });
  assert.deepEqual(windows, [[100, 1099]]);
  assert.deepEqual(requests, []);
});
