import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { FaucetType, FetchedNote, InputNoteState, MidenClient, Note, NoteId, NoteRecipient, NoteType, Word, type NoteFile, type NoteTag } from '@miden-sdk/miden-sdk';
import { payeeScripts } from '../src/miden/account/assets.ts';
import { NoteSearch, type SearchedNotes } from '../src/miden/account/note-search.ts';
import { prepareClaim } from '../src/miden/payments/prepare.ts';
import type { Preparation } from '../src/miden/proposals/preparation.ts';

/** An account that shares its tag with a busy one: about 3,000 foreign notes and three of its own on a long chain. */
async function busyTag(t: TestContext) {
  const chain = await MidenClient.createMock();
  t.after(() => chain[Symbol.asyncDispose]());
  await chain.syncChain();
  const payee = (await chain.accounts.create()).id(), neighbor = (await chain.accounts.create()).id();
  const faucet = (await chain.accounts.create({ type: FaucetType.FungibleFaucet, symbol: 'TEST', decimals: 0, maxSupply: 100n })).id();
  for (const amount of [1n, 2n, 3n]) await chain.transactions.mint({ account: faucet, to: payee, amount, type: 'public' });
  await chain.transactions.mint({ account: faucet, to: neighbor, amount: 4n, type: 'public' });
  await chain.proveBlock();
  await chain.syncChain();
  const real = async (account: typeof payee) => (await chain.notes.listAvailable({ account }))
    .map(record => ({ note: record.toNote(), proof: record.inclusionProof()! }));
  const amountOf = ({ note }: { note: { assets(): { fungibleAssets(): { amount(): bigint }[] } } }) => note.assets().fungibleAssets()[0].amount();
  const mine = (await real(payee)).sort((a, b) => Number(amountOf(a) - amountOf(b)));
  const [foreign] = await real(neighbor);

  const height = 2_000_000;
  const entries = new Map<string, { block: number; content: typeof foreign }>();
  const put = (content: typeof foreign, block: number, serial?: Word) => {
    if (serial) {
      const { note, proof } = content;
      const recipient = new NoteRecipient(serial, note.recipient().script(), note.recipient().storage());
      content = { note: new Note(note.assets(), note.metadata(), recipient), proof };
    }
    const id = content.note.id().toString();
    entries.set(id, { block, content });
    return id;
  };
  const [old, claimed, recent] = [put(mine[0], 0), put(mine[1], 1_950_000), put(mine[2], height)];
  const others = Array.from({ length: 3_000 }, (_, n) => put(foreign, 1_700_100 + n * 100, new Word(new BigUint64Array([BigInt(n + 1), 0n, 0n, 0n]))));
  const spent = new Set([mine[1].note.nullifier().toHex()]);

  const ranges: [from: number, to: number][] = [], reads: string[][] = [];
  const rpc = {
    async syncNotes(from: number, to: number, _tags: NoteTag[]) {
      ranges.push([from, to]);
      const listed = [...entries].filter(([, { block }]) => block >= from && block <= to);
      return { notes: () => listed.map(([id]) => ({ noteType: () => NoteType.Public, noteId: () => NoteId.fromHex(id) })) };
    },
    async getNotesById(ids: NoteId[]) {
      reads.push(ids.map(String));
      return ids.filter(id => entries.has(id.toString())).map(id => {
        const { note, proof } = entries.get(id.toString())!.content;
        return new FetchedNote(id, note.metadata(), proof, note);
      });
    },
    async getBlockHeaderByNumber() { return { blockNum: () => height }; },
    async getNullifierCommitHeights(nullifiers: Word[]) {
      return nullifiers.filter(value => spent.has(value.toHex())).map(value => ({ nullifier: () => value, blockNum: (): number => height }));
    },
  };
  const imported: string[] = [], refuse: Error[] = [];
  const store = { notes: { async import(file: NoteFile) {
    if (refuse.length) throw refuse.pop();
    const id = file.note()!.id().toString();
    imported.push(id);
    return id;
  }, async get(id: string) {
    return imported.includes(id) ? { id: () => NoteId.fromHex(id), state: () => InputNoteState.Committed,
      isProcessing: () => false, isConsumed: () => false, isInclusionPending: () => false, isAuthenticated: () => true } : null;
  } } };
  type Services = ConstructorParameters<typeof NoteSearch>[0];
  const search = (options: Partial<Services> = {}) => {
    const saves: SearchedNotes[] = [];
    const run = new NoteSearch({ rpc: rpc as unknown as Services['rpc'], accountId: payee.toString(), height, check() {},
      save: value => { saves.push(value); }, ...options });
    return { run, saves, importFound: () => run.importFound(store as unknown as MidenClient) };
  };
  return { scripts: payeeScripts().join(), height, old, claimed, recent, foreign: others[0], mine, spent, rpc, ranges, reads, imported, refuse, put, search };
}

test('a search on a busy tag covers every block once, latest first, and keeps what it has covered', async t => {
  const f = await busyTag(t);
  const { run, saves, importFound } = f.search();
  await run.resume();

  assert.equal(f.ranges[0][1], f.height);
  assert.equal(f.ranges.at(-1)![0], 0);
  for (let i = 1; i < f.ranges.length; i++) assert.equal(f.ranges[i][1], f.ranges[i - 1][0] - 1, 'no block is skipped or read twice');
  assert.ok(f.ranges.length > 2 && f.ranges.length < 10, 'long quiet stretches need few requests');
  assert.ok(f.reads.every(ids => ids.length <= 100));
  assert.equal(new Set(f.reads.flat()).size, 3_003);
  assert.equal(f.reads.flat().length, 3_003);
  assert.deepEqual(saves.at(-1), { from: 0, to: f.height, open: [f.recent, f.old], scripts: f.scripts });
  assert.deepEqual(saves.slice(1).map(({ from }) => from), f.ranges.map(([from]) => from), 'an interrupted search loses one range at most');

  assert.equal(await importFound(), true);
  assert.deepEqual(f.imported, [f.recent, f.old], 'a claimed note and notes for other accounts stay out');
  const requests = f.ranges.length;
  await run.resume();
  assert.equal(f.ranges.length, requests, 'a complete search does not start again');
});

test('a busy stretch after a quiet one is read in short steps', async t => {
  const f = await busyTag(t), list = f.rpc.syncNotes;
  // The client refuses to list too many notes at once.
  const listAtMost = (limit: number) => {
    f.rpc.syncNotes = async (...args) => {
      const listed = await list(...args);
      if (listed.notes().length > limit) throw new Error('failed to sync notes: rpc pagination error: too many pagination iterations');
      return listed;
    };
  };
  for (const limit of [5_000, 1_500]) {
    listAtMost(limit);
    f.reads.length = 0;
    const read = [0];
    const { run, importFound } = f.search({ height: 2_200_000, save() { read.push(f.reads.flat().length); } });
    await run.resume();
    assert.equal(await importFound(), true);
    assert.equal(new Set(f.reads.flat()).size, 3_003);
    assert.equal(read.at(-1), 3_003, 'narrowing repeats the list, never the contents');
    assert.ok(read.every((count, i) => i === 0 || count - read[i - 1] <= 2_000), 'an interruption loses one short step');
  }
  listAtMost(0);
  const { run, importFound } = f.search();
  await run.resume();
  assert.equal(await importFound(), false, 'a block that cannot be listed ends the attempt');
});

test('a failed read keeps what was found and continues from there', async t => {
  const f = await busyTag(t);
  const { run, saves, importFound } = f.search();
  const read = f.rpc.getNotesById;
  let failures = 0;
  f.rpc.getNotesById = async ids => {
    if (f.reads.length < 15 || failures === 2) return read(ids);
    // First the connection drops, then the node omits a note that it listed.
    if (failures++ === 0) throw new Error('Unavailable');
    return (await read(ids)).slice(1);
  };
  await run.resume();
  assert.equal(run.error, 'search_failed');
  assert.equal(await importFound(), false);
  assert.deepEqual(f.imported, [f.recent]);
  const { from } = saves.at(-1)!;
  assert.ok(from > 0 && from < f.height);

  for (const attempt of ['an omitted note', 'a working node']) {
    f.ranges.length = 0;
    await run.resume();
    assert.equal(f.ranges[0][1], from - 1, attempt);
  }
  assert.equal(await importFound(), true);
  assert.equal(run.error, undefined);
  assert.deepEqual(f.imported, [f.recent, f.old], 'a retry does not repeat a payment');
  assert.deepEqual(saves.at(-1), { from: 0, to: f.height, open: [f.recent, f.old], scripts: f.scripts });
});

test('a permanently omitted note leaves a retryable interval without hiding older payments or its neighbors', async t => {
  const f = await busyTag(t);
  const { run, saves, importFound } = f.search();
  const read = f.rpc.getNotesById;
  f.rpc.getNotesById = ids => read(ids.filter(id => id.toString() !== f.claimed));
  await run.resume();
  assert.equal(run.error, 'missing_notes');
  assert.equal(await importFound(), false);
  assert.deepEqual(f.imported, [f.recent, f.old]);
  const saved = saves.at(-1)!;
  assert.deepEqual(saved.pending, [[1_900_001, f.height]]);
  assert.equal(saved.from, 0);
  f.ranges.length = 0;
  await run.resume();
  assert.equal(await importFound(), false);
  assert.deepEqual(f.ranges, saved.pending);
  assert.deepEqual(f.imported, [f.recent, f.old]);

  f.rpc.getNotesById = read;
  f.ranges.length = f.imported.length = 0;
  const reload = f.search({ saved });
  await reload.run.resume();
  assert.equal(await reload.importFound(), true);
  assert.equal(reload.run.error, undefined);
  assert.deepEqual(f.ranges, saved.pending, 'a new session retries only the unfinished interval');
  assert.deepEqual(reload.saves.at(-1), { from: 0, to: f.height, open: [f.recent, f.old], scripts: f.scripts });
});

test('a public search retries ambiguous rows without importing a different or unsolicited payment', async t => {
  const f = await busyTag(t);
  const read = f.rpc.getNotesById;
  const saved = { from: 1, to: f.height, open: [], scripts: f.scripts };
  for (const mode of ['different body', 'duplicate']) {
    const { run, saves, importFound } = f.search({ saved });
    f.rpc.getNotesById = async ids => {
      assert.deepEqual(ids.map(String), [f.old]);
      const [old, recent] = await read([ids[0], NoteId.fromHex(f.recent)]);
      return mode === 'duplicate' ? [old, old, recent]
        : [new FetchedNote(ids[0], recent.metadata, recent.inclusionProof, recent.note), recent];
    };
    await run.resume();
    assert.equal(await importFound(), false);
    assert.deepEqual(f.imported, []);
    assert.deepEqual(saves.at(-1)?.pending, [[0, 0]]);
    f.rpc.getNotesById = read;
    await run.resume();
    assert.equal(await importFound(), true);
    assert.deepEqual(f.imported.splice(0), [f.old]);
  }
});

test('a successful import with a crossed proof retries only that public note, even after a reload', async t => {
  const chain = await MidenClient.createMock();
  t.after(() => chain[Symbol.asyncDispose]());
  await chain.syncChain();
  const payee = (await chain.accounts.create()).id();
  const faucet = (await chain.accounts.create({ type: FaucetType.FungibleFaucet, symbol: 'TEST', decimals: 0, maxSupply: 100n })).id();
  for (const amount of [1n, 2n]) await chain.transactions.mint({ account: faucet, to: payee, amount, type: 'public' });
  await chain.proveBlock();
  await chain.syncChain();
  const records = await chain.notes.listAvailable({ account: payee });
  const [first, second] = records, id = first.id()!.toString(), neighbor = second.id()!.toString();
  const account = await chain.accounts.export(payee);
  const device = async () => {
    const client = await MidenClient.createMock({ serializedMockChain: Uint8Array.from(await chain.serializeMockChain()) });
    t.after(() => client[Symbol.asyncDispose]());
    await client.syncChain();
    await client.accounts.import({ file: account });
    return client;
  };
  const reads: string[][] = [];
  let crossed = true;
  const rpc = {
    async syncNotes() {
      return { notes: () => records.map(record => ({ noteType: () => NoteType.Public, noteId: () => record.id() })) };
    },
    async getNotesById(ids: NoteId[]) {
      reads.push(ids.map(String));
      return ids.map(requested => {
        const record = requested.toString() === id ? first : second;
        const proof = crossed ? second.inclusionProof() : record.inclusionProof();
        return new FetchedNote(requested, record.metadata()!, proof!, record.toNote());
      });
    },
    async getNullifierCommitHeights() { return []; },
  };
  const height = await chain.getSyncHeight();
  let saved: SearchedNotes | undefined;
  const search = () => new NoteSearch({ rpc: rpc as unknown as ConstructorParameters<typeof NoteSearch>[0]['rpc'],
    height, accountId: payee.toString(), check() {}, saved, save(value) { saved = value; } });
  const client = await device(), run = search();
  await run.resume();
  assert.equal(await run.importFound(client), false);
  assert.equal(run.error, 'import_failed');
  assert.deepEqual((await client.notes.listAvailable({ account: payee })).map(note => note.id()!.toString()), [neighbor]);
  assert.deepEqual(saved?.open, [id, neighbor]);

  assert.equal(await run.importFound(client), false);
  assert.equal(run.error, 'import_failed');
  assert.deepEqual(saved?.open, [id, neighbor]);
  crossed = false;
  await run.resume();
  assert.equal(await run.importFound(client), true);
  assert.equal(run.error, undefined);
  assert.deepEqual(reads, [[id, neighbor], [id], [id]]);
  assert.equal((await client.notes.listAvailable({ account: payee })).length, 2);

  const reopened = await device(), next = search();
  await next.resume();
  assert.equal(await next.importFound(reopened), true);
  assert.equal((await reopened.notes.listAvailable({ account: payee })).length, 2);
});

test('abort before the first block lookup stops a new search without contacting the RPC', async t => {
  const f = await busyTag(t);
  const stop = new AbortController();
  const { run } = f.search({ check: () => stop.signal.throwIfAborted() });
  const result = run.resume();
  stop.abort();
  await result;
  assert.deepEqual(f.ranges, []);
});

test('the next session reads only later blocks and the payments left unclaimed', async t => {
  const f = await busyTag(t);
  const first = f.search();
  await first.run.resume();
  const saved = first.saves.at(-1)!;
  f.reads.length = f.ranges.length = 0;

  // Another device claims one payment. A later one arrives with a foreign note.
  const height = f.height + 20_000, later = f.put(f.mine[1], f.height + 1);
  f.spent.clear();
  f.spent.add(f.mine[0].note.nullifier().toHex());
  const next = f.search({ height, saved });
  await next.run.resume();
  assert.deepEqual(f.ranges, [[f.height + 1, height]]);
  assert.deepEqual(f.reads, [[f.recent, f.old], [later]]);
  assert.equal(await next.importFound(), true);
  assert.deepEqual(f.imported, [f.recent, later]);
  assert.deepEqual(next.saves.at(-1), { from: 0, to: height, open: [f.recent, later], scripts: f.scripts });
});

test('a failure among the new blocks does not repeat a payment or skip a block', async t => {
  const f = await busyTag(t);
  const saved = { from: 0, to: 1_700_000, open: [f.old], scripts: f.scripts };
  const { run, saves, importFound } = f.search({ saved });
  const list = f.rpc.syncNotes;
  f.rpc.syncNotes = async (...args) => {
    if (f.ranges.length === 1) throw new Error('Unavailable');
    return list(...args);
  };
  await run.resume();
  assert.deepEqual(saves, [], 'the new blocks count once all of them are read');
  assert.equal(await importFound(), false);
  assert.deepEqual(f.imported, [f.old, f.recent]);

  f.rpc.syncNotes = list;
  f.ranges.length = 0;
  await run.resume();
  assert.equal(await importFound(), true);
  assert.deepEqual([f.ranges[0][1], f.ranges.at(-1)![0]], [f.height, saved.to + 1]);
  assert.deepEqual(f.imported, [f.old, f.recent]);
  assert.deepEqual(saves, [{ ...saved, to: f.height, open: [f.old, f.recent] }]);
});

test('a record that cannot be trusted starts a new search', async t => {
  const f = await busyTag(t);
  const saved = { from: 0, to: 900, open: [f.old], scripts: f.scripts };
  const ranges = async (value: unknown) => {
    f.ranges.length = 0;
    await f.search({ height: 1_000, saved: value as SearchedNotes }).run.resume();
    return f.ranges;
  };
  assert.deepEqual(await ranges(saved), [[901, 1_000]]);
  assert.deepEqual(await ranges({ ...saved, from: 901 }), [[901, 1_000], [0, 900]], 'nothing was covered yet');
  for (const [field, values] of Object.entries({
    from: [undefined, null, -1, 902, 0.5, '0'], to: [undefined, null, 1_001, 1.5],
    // The last three are an invalid ID, a note this chain does not have and a note for another account.
    open: [undefined, 'all', [1], ['0x01'], [f.old.toUpperCase()], ['0x' + 'f'.repeat(64)], [f.old, '0x' + '01'.repeat(32)], [f.old, f.foreign]],
    scripts: [undefined, 'the scripts of another Miden version'],
    pending: [null, 1, 'bad', [[0]], [[0, 1000]], [[3, 5], [4, 6]], [[10, 11]]],
  })) for (const value of values) assert.deepEqual(await ranges({ ...saved, [field]: value }), [[0, 1_000]], `${field}: ${String(value)}`);
  for (const value of [undefined, null, 1, 'damaged', []]) assert.deepEqual(await ranges(value), [[0, 1_000]]);
});

test('many payments reach the account a few at a time, and one that fails is not lost', async t => {
  const f = await busyTag(t);
  for (let n = 1; n <= 11; n++) f.put(f.mine[2], 1_000, new Word(new BigUint64Array([0n, BigInt(n), 0n, 0n])));
  const { run, importFound } = f.search();
  await run.resume();
  f.refuse.push(new Error('Unavailable'));
  assert.equal(await importFound(), false);
  assert.equal(run.error, 'import_failed');
  assert.equal(f.imported.length, 9);
  f.refuse.push(new Error('Unavailable'));
  assert.equal(await importFound(), false);
  assert.equal(f.imported.length, 12);
  assert.equal(await importFound(), true);
  assert.equal(run.error, undefined);
  assert.equal(f.imported.length, 13);
});

test('an interrupted search resumes in the next session', async t => {
  const f = await busyTag(t);
  let active = true, reads = 0;
  const list = f.rpc.syncNotes;
  const first = f.search({ check() { if (!active) throw new Error('Session ended'); } });
  f.rpc.syncNotes = async (...args) => {
    if (f.ranges.length === 2) { active = false; reads = f.reads.length; }
    return list(...args);
  };
  await first.run.resume();
  assert.deepEqual([f.ranges.length, f.reads.length], [3, reads], 'a closed session makes no further request');
  const saved = first.saves.at(-1)!;
  assert.deepEqual(saved, { from: f.ranges[1][0], to: f.height, open: [f.recent], scripts: f.scripts });
  await assert.rejects(first.importFound(), /Session ended/);

  f.rpc.syncNotes = list;
  f.ranges.length = f.imported.length = 0;
  const next = f.search({ height: f.height + 10, saved });
  await next.run.resume();
  assert.deepEqual(f.ranges.slice(0, 2).map(([, to]) => to), [f.height + 10, saved.from - 1]);
  assert.equal(await next.importFound(), true);
  assert.deepEqual(f.imported, [f.recent, f.old]);
});

test('a claim by note ID tells an unfinished search from a missing payment', async () => {
  const tokenId = '0x69817bcc6fb9f99127c2245f6979c5', noteId = '0x' + '01'.repeat(32);
  const steps: string[] = [];
  const claim = (complete: boolean) => prepareClaim({
    id: tokenId, tokenId, prepareReview: (run: () => Promise<unknown>) => run(),
    accountState: { async importFoundNotes() { steps.push('import'); return complete; } },
    client: { syncChain: async () => ({}), notes: { async listAvailable() { steps.push('list'); return []; } } },
  } as unknown as Preparation<'remote'>, noteId);
  await assert.rejects(claim(false), /still looking for earlier payments/);
  await assert.rejects(claim(true), /no longer available/);
  assert.deepEqual(steps, ['import', 'list', 'import', 'list']);
});

test('a public search retries an inconsistent spend instead of permanently skipping the payment', async t => {
  const f = await busyTag(t);
  const target = f.mine[2].note.nullifier().toHex();
  const original = f.rpc.getNullifierCommitHeights;
  let heights = [f.height + 1];
  f.rpc.getNullifierCommitHeights = async words => {
    const rows = await original(words);
    const word = words.find(value => value.toHex() === target);
    if (word) for (const height of heights) rows.push({ nullifier: () => word, blockNum: () => height });
    return rows;
  };
  const search = f.search();
  await search.run.resume();
  assert.equal(search.run.error, 'missing_notes');
  assert.equal(await search.importFound(), false);
  assert.deepEqual(f.imported, [f.old]);
  const saved = search.saves.at(-1)!;
  assert.ok(saved.pending?.length);
  const next = f.search({ saved });
  for (heights of [[f.mine[2].proof.location().blockNum() - 1], [f.height + 1, f.height], [f.height, f.height - 1]]) {
    await next.run.resume();
    assert.equal(next.run.error, 'missing_notes');
  }
  f.rpc.getNullifierCommitHeights = original;
  await next.run.resume();
  assert.equal(await next.importFound(), true);
  assert.ok(f.imported.includes(f.recent));
  assert.equal(next.run.error, undefined);
});

test('a spend above the search snapshot is valid when the chain has advanced', async t => {
  const f = await busyTag(t);
  const updated = f.height + 1;
  const tip = t.mock.method(f.rpc, 'getBlockHeaderByNumber', async () => ({ blockNum: () => updated }));
  f.rpc.getNullifierCommitHeights = async words => words.filter(word => f.spent.has(word.toHex()))
    .map(word => ({ nullifier: () => word, blockNum: () => updated }));
  const { run, saves } = f.search();
  await run.resume();
  assert.equal(run.error, undefined);
  assert.equal(tip.mock.callCount(), 1);
  assert.deepEqual(saves.at(-1)?.open, [f.recent, f.old]);
});
