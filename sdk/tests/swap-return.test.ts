import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  Endpoint, FaucetType, FetchedNote, FungibleAsset, InputNote, MidenClient, Note, NoteAndArgs, NoteAndArgsArray, NoteArray,
  NoteAssets, NoteDetails, NoteFile, NoteInclusionProof, NoteMetadata, NoteType, RpcClient,
} from '@miden-sdk/miden-sdk';
import { importSwapReturn } from '../src/miden/swaps/return.ts';
import type { SwapReturnOptions } from '../src/miden/swaps/types.ts';

test('a fresh maker recovers the private P2ID from the block that filled the saved SWAP', async t => {
  const chain = await MidenClient.createMock();
  t.after(() => chain[Symbol.asyncDispose]());
  await chain.syncChain();
  async function mine(client = chain) { await client.proveBlock(); await client.syncChain(); }
  const maker = await chain.accounts.create(), taker = await chain.accounts.create(), payer = await chain.accounts.create();
  const token = { type: FaucetType.FungibleFaucet, symbol: 'SAME', decimals: 2, maxSupply: 9_999n } as const;
  const give = await chain.accounts.create(token), want = await chain.accounts.create(token);
  for (const [faucet, account] of [[give, maker], [want, taker], [want, payer]]) {
    await chain.transactions.mint({ account: faucet.id(), to: account.id(), amount: 100n, type: 'private' });
    await mine();
    const [funds] = await chain.notes.listAvailable({ account: account.id() });
    await chain.transactions.consume({ account: account.id(), notes: [funds.id()!.toString()] });
    await mine();
  }
  const created = await chain.transactions.swap({ account: maker.id(), type: 'private', paybackType: 'private',
    offer: { token: give.id(), amount: 19n }, request: { token: want.id(), amount: 23n } });
  const offer = created.result.executedTransaction().userOutputNotes()[0].intoFull()!;
  const [expected] = created.result.futureNotes();
  const file = (details: NoteDetails, tag = expected.tag, afterBlock = 0) =>
    Uint8Array.from(NoteFile.fromExpectedNote(details, tag, afterBlock).serialize());
  const offeredDetails = new NoteDetails(offer.assets(), offer.recipient());
  const offerFile = file(offeredDetails, offer.metadata().tag());
  const returnFile = file(expected.noteDetails);
  const noteId = offer.id().toString();
  await mine();
  const offerProof = (await chain.notes.get(noteId))!.inclusionProof()!;
  const offerBlock = offerProof.location().blockNum();
  const request = (await chain.feeAwareTransactionRequestBuilder(taker.id()))
    .withInputNotes(new NoteAndArgsArray([new NoteAndArgs(offer)])).build();
  const before = (await chain.transactions.captureAnchor(request)).blockHeader();
  const beforeFill = Uint8Array.from(await chain.serializeMockChain());
  const takerFile = await chain.accounts.export(taker.id()), payerFile = await chain.accounts.export(payer.id());
  const filled = await chain.transactions.consume({ account: taker.id(), notes: [noteId] });
  const canonical = new Note(expected.noteDetails.assets(), new NoteMetadata(taker.id(), NoteType.Private, expected.tag),
    expected.noteDetails.recipient());
  const returnId = canonical.id().toString();
  assert.equal(filled.result.executedTransaction().userOutputNotes()[0].id().toString(), returnId);
  // Same tag, issuer and amount; its independent P2ID serial makes it a different payment.
  const other = await chain.transactions.mint({ account: want.id(), to: maker.id(), amount: 23n, type: 'private' });
  const otherNote = other.result.executedTransaction().userOutputNotes()[0].intoFull()!;
  await mine();
  const after = (await chain.transactions.captureAnchor(request)).blockHeader();
  const canonicalProof = (await chain.notes.get(returnId))!.inclusionProof()!;
  const otherProof = (await chain.notes.get(otherNote.id().toString()))!.inclusionProof()!;
  const h = canonicalProof.location().blockNum();
  assert.equal(otherProof.location().blockNum(), h);
  const makerId = maker.id().toString(), makerBackup = await chain.accounts.export(maker.id());
  async function freshDevice(source: MidenClient) {
    const device = await MidenClient.createMock({ serializedMockChain: Uint8Array.from(await source.serializeMockChain()) });
    t.after(() => device[Symbol.asyncDispose]());
    await device.syncChain();
    await device.accounts.import({ file: makerBackup });
    return device;
  }
  const fresh = await freshDevice(chain);
  assert.equal(await fresh.notes.get(returnId), null);
  const network = { rpcUrl: 'https://rpc.invalid' };
  const rpc = new RpcClient(new Endpoint(network.rpcUrl));
  const row = (note: Note, proof: NoteInclusionProof) => ({
    metadata: () => note.metadata(), noteId: () => note.id(), inclusionProof: () => proof,
  });
  const valid = row(canonical, canonicalProof), unrelated = row(otherNote, otherProof);
  let visible: FetchedNote[] = [];
  let spentAt: number | undefined, scanned = h, scanHeader = after, rpcHeader = after;
  let rows = [unrelated, valid];
  const lookup = t.mock.method(rpc, 'getNotesById', async (ids: Parameters<typeof rpc.getNotesById>[0]) => {
    assert.deepEqual(ids.map(id => id.toString()), [noteId]);
    return visible;
  });
  t.mock.method(rpc, 'getBlockHeaderByNumber', async (height: number) => height === offerBlock ? before : rpcHeader);
  const nullifierLookup = t.mock.method(rpc, 'getNullifierCommitHeight', async (id: Parameters<typeof rpc.getNullifierCommitHeight>[0], from: number) => {
    assert.equal(id.toHex(), offer.nullifier().toHex());
    assert.equal(from, offerBlock);
    return spentAt;
  });
  const scan = t.mock.method(rpc, 'syncNotes', async (from: number, to: number, tags: Parameters<typeof rpc.syncNotes>[2]) => {
    assert.deepEqual([from, to], [h, h]);
    assert.deepEqual(tags.map(tag => tag.asU32()), [expected.tag.asU32()]);
    return { blockTo: () => scanned, blocks: () => [{ blockHeader: () => scanHeader, notes: () => rows }] };
  });
  let consents = 0;
  const options: SwapReturnOptions = { noteId, offerFile, returnFile, confirmDisclosure: detail => {
    consents++;
    assert.deepEqual(detail, { action: 'swap-return', accountId: makerId, noteId,
      offeredAsset: { faucetId: give.id().toString(), amount: 19n },
      expectedAsset: { faucetId: want.id().toString(), amount: 23n },
      rpc: { url: network.rpcUrl, receives: 'offer-id-nullifier-prefix-return-tag-and-chain-sync' } });
    return true;
  } };
  const recover = (changes: Partial<SwapReturnOptions> = {}, device = fresh, account = makerId) =>
    importSwapReturn(device, rpc, network, account, { ...options, ...changes }, new AbortController().signal);
  let approved = false;
  await assert.rejects(importSwapReturn(fresh, rpc, network, makerId, { ...options, confirmDisclosure: () => { approved = true; return true; } },
    new AbortController().signal, async () => {
      assert.equal(approved, true);
      throw new Error('RPC changed after consent');
    }), /RPC changed after consent/);
  assert.equal(nullifierLookup.mock.callCount(), 0);
  const incorrect = new NoteDetails(new NoteAssets([new FungibleAsset(give.id(), 23n)]), expected.noteDetails.recipient());
  await assert.rejects(recover({ returnFile: file(incorrect) }), /requested swap asset/i);
  await assert.rejects(recover({ noteId: otherNote.id().toString() }), /original offer ID/i);
  await assert.rejects(recover({}, fresh, taker.id().toString()), /original offer ID/i);
  await assert.rejects(recover({ returnFile: offerFile }), /saved return/i);
  const committed = (note: Note, proof: NoteInclusionProof) =>
    Uint8Array.from(NoteFile.fromInputNote(InputNote.authenticated(note, proof)).serialize());
  await assert.rejects(recover({ offerFile: committed(offer, offerProof) }), /expected note files/i);
  await assert.rejects(recover({ returnFile: committed(canonical, canonicalProof) }), /expected note files/i);
  await assert.rejects(recover({ offerFile: Uint8Array.from(NoteFile.fromNoteDetails(offeredDetails).serialize()) }), /offer tag/i);
  await assert.rejects(recover({ returnFile: file(expected.noteDetails, offer.metadata().tag()) }), /saved return/i);
  await assert.rejects(recover({ returnFile: file(expected.noteDetails, expected.tag, 1) }), /block hint/i);
  for (const key of ['offerFile', 'returnFile'] as const) {
    // Protobuf preserves compatibility by ignoring unknown fields. Neither maker file may carry unreviewed bytes.
    const extended = Uint8Array.from([...options[key], 0xa2, 0x06, 0x03, 1, 2, 3]);
    assert.deepEqual(Uint8Array.from(NoteFile.deserialize(extended).serialize()), options[key]);
    await assert.rejects(recover({ [key]: extended }), /original encoding/i);
  }
  assert.equal(consents, 0);
  await assert.rejects(recover({ confirmDisclosure: () => false }), /permission/i);
  assert.equal(lookup.mock.callCount(), 0);
  assert.deepEqual(await recover(), { status: 'awaiting-offer' });
  assert.equal(nullifierLookup.mock.callCount(), 0);
  visible = [new FetchedNote(offer.id(), offer.metadata(), canonicalProof)];
  await assert.rejects(recover(), /offer has no matching inclusion proof/i);
  assert.equal(nullifierLookup.mock.callCount(), 0);
  visible = [new FetchedNote(offer.id(), offer.metadata(), offerProof)];
  await assert.rejects(recover({ offerFile: file(offeredDetails, offer.metadata().tag(), offerBlock + 1),
    returnFile: file(expected.noteDetails, expected.tag, offerBlock + 1) }), /block hint.*inclusion/i);
  assert.equal(nullifierLookup.mock.callCount(), 0);
  assert.deepEqual(await recover(), { status: 'awaiting-fill' });
  assert.equal(scan.mock.callCount(), 0);
  spentAt = h;
  const unresolved = { status: 'unresolved', block: h };
  scan.mock.mockImplementationOnce(async () => { throw new Error('RPC scan unavailable'); });
  assert.deepEqual(await recover(), unresolved);
  rows = [unrelated];
  assert.deepEqual(await recover(), unresolved);
  rows = [row(canonical, otherProof)];
  assert.deepEqual(await recover(), unresolved);
  rows = [valid]; scanned = h - 1;
  assert.deepEqual(await recover(), unresolved);
  scanned = h; scanHeader = before;
  assert.deepEqual(await recover(), unresolved);
  scanHeader = after;
  await t.test('two genuine matching P2IDs from different accounts in the fill block stay unresolved', async t => {
    const fork = await MidenClient.createMock({ serializedMockChain: beforeFill });
    t.after(() => fork[Symbol.asyncDispose]());
    await fork.syncChain();
    await fork.accounts.import({ file: takerFile }); await fork.accounts.import({ file: payerFile });
    await fork.notes.import(NoteFile.fromInputNote(InputNote.authenticated(offer, offerProof)));
    await fork.transactions.consume({ account: taker.id(), notes: [noteId] });
    const separate = new Note(expected.noteDetails.assets(), new NoteMetadata(payer.id(), NoteType.Private, expected.tag),
      expected.noteDetails.recipient());
    const outputs = new NoteArray();
    outputs.push(separate);
    const pay = (await fork.feeAwareTransactionRequestBuilder(payer.id())).withOwnOutputNotes(outputs).build();
    await fork.transactions.submit(payer.id(), pay);
    await mine(fork);
    const forkHeader = (await fork.transactions.captureAnchor(pay)).blockHeader();
    assert.equal(forkHeader.blockNum(), h);
    const snapshot = Uint8Array.from(await fork.serializeMockChain());
    async function lookupProof(note: Note) {
      // Private notes share a store key here. Each unsynced reader supplies its own note body;
      // importing by exact ID then fetches the real proof from the fork's MockChain RPC.
      const reader = await MidenClient.createMock({ serializedMockChain: snapshot });
      try {
        await reader.notes.import(NoteFile.fromInputNote(InputNote.authenticated(note, NoteInclusionProof.mockAtBlock(h + 1))));
        await reader.notes.import(NoteFile.fromNoteId(note.id()));
        const proof = (await reader.notes.get(note.id().toString()))!.inclusionProof()!;
        assert.equal(proof.location().blockNum(), h);
        assert.ok(proof.notePath().verify(BigInt(proof.location().blockNoteTreeIndex()), note.commitment(), forkHeader.noteRoot()));
        return proof;
      } finally { await reader[Symbol.asyncDispose](); }
    }
    const fillProof = await lookupProof(canonical), separateProof = await lookupProof(separate);
    assert.notEqual(canonical.id().toString(), separate.id().toString());
    assert.notEqual(fillProof.location().blockNoteTreeIndex(), separateProof.location().blockNoteTreeIndex());
    rpcHeader = scanHeader = forkHeader;
    rows = [row(canonical, fillProof), row(separate, separateProof)];
    const restored = await freshDevice(fork);
    try {
      assert.deepEqual(await recover({}, restored), unresolved);
      assert.equal((await restored.notes.list()).length, 0);
    }
    finally { rpcHeader = scanHeader = after; }
  });
  assert.equal((await fresh.notes.list()).length, 0);
  rows = [unrelated, valid];
  assert.deepEqual(await recover(), { status: 'imported', noteId: returnId, block: h });
  assert.deepEqual(await recover(), { status: 'imported', noteId: returnId, block: h });
  await fresh.transactions.consume({ account: maker.id(), notes: [returnId] });
  await t.test('a maker cannot start a second claim while the return is being consumed', async () => {
    assert.equal((await fresh.notes.get(returnId))?.isProcessing(), true);
    await assert.rejects(recover(), { code: 'account_busy' });
  });
  await mine(fresh);
  assert.deepEqual(await recover(), { status: 'consumed', noteId: returnId, block: h });
  assert.equal(await fresh.accounts.getBalance(maker.id(), want.id()), 23n);
  assert.deepEqual(await recover({}, await freshDevice(fresh)), { status: 'consumed', noteId: returnId, block: h });
});
