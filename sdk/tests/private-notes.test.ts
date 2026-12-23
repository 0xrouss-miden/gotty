import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  FaucetType, FetchedNote, FungibleAsset, InputNote, MidenClient, Note, NoteAndArgs, NoteAndArgsArray, NoteAssets,
  NoteAttachment, NoteDetails, NoteFile, NoteMetadata, NoteTag, NoteType, VaultAsset, Word,
} from '@miden-sdk/miden-sdk';
import { importPrivateP2id, inspectPrivateClaim } from '../src/miden/notes/private.ts';

test('a fresh recipient authenticates the selected faucet and claims its private note exactly once', async t => {
  const issuer = await MidenClient.createMock();
  t.after(() => issuer[Symbol.asyncDispose]());
  await issuer.syncChain();
  const recipient = await issuer.accounts.create();
  const token = { type: FaucetType.FungibleFaucet, symbol: 'TEST', maxSupply: 9_999_999n } as const;
  const faucet = await issuer.accounts.create({ ...token, decimals: 4 });
  const other = await issuer.accounts.create({ ...token, decimals: 6 });
  const amount = 100_001n;
  for (const account of [faucet, other]) {
    await issuer.transactions.mint({ account: account.id(), to: recipient.id(), amount, type: 'private' });
  }
  await issuer.proveBlock();
  await issuer.syncChain();

  const available = await issuer.notes.listAvailable({ account: recipient.id() });
  const forFaucet = (id: string) => available.find(record =>
    record.details().assets().fungibleAssets()[0]?.faucetId().toString() === id);
  const issued = forFaucet(faucet.id().toString());
  assert.ok(issued && forFaucet(other.id().toString()));
  assert.notEqual(faucet.id().toString(), other.id().toString());
  const note = issued.toNote();
  const noteId = note.id().toString();
  const request = (await issuer.feeAwareTransactionRequestBuilder(recipient.id()))
    .withInputNotes(new NoteAndArgsArray([new NoteAndArgs(note)])).build();
  const header = (await issuer.transactions.captureAnchor(request)).blockHeader();
  const issuerProof = new FetchedNote(note.id(), note.metadata(), issued.inclusionProof()!);
  const bytesFor = (assets: NoteAssets) => Uint8Array.from(
    NoteFile.fromExpectedNote(new NoteDetails(assets, note.recipient()), note.metadata().tag(), 0).serialize(),
  );
  const original = bytesFor(note.assets());
  await t.test('a checkout can inspect only the exact P2ID credit before requesting network access', async t => {
    const account = recipient.id().toString(), expected = faucet.id().toString();
    const inspect = (data: Uint8Array, id = noteId, target = account, asset = expected, value = amount) =>
      inspectPrivateClaim(data, id, target, asset, value);
    const raw = Uint8Array.from(note.serialize());
    const authenticated = Uint8Array.from(NoteFile.fromInputNote(issued.toInputNote()).serialize());
    assert.deepEqual(inspect(original), { noteId, recipientId: account, faucetId: expected, amount, senderId: undefined });
    // Importing details alone returns a real metadata-independent commitment, distinct from the NoteId.
    const empty = await MidenClient.createMock();
    t.after(() => empty[Symbol.asyncDispose]());
    const detailsCommitment = await empty.notes.import(NoteFile.deserialize(original));
    assert.notEqual(detailsCommitment, noteId);
    for (const data of [raw, authenticated]) {
      assert.equal(inspect(data).senderId, note.metadata().sender().toString());
      assert.throws(() => inspect(data, detailsCommitment));
      assert.throws(() => inspect(data, forFaucet(other.id().toString())!.id()!.toString()));
    }
    for (const data of [original, raw, authenticated]) {
      assert.throws(() => inspect(Uint8Array.from([...data, 0])));
      assert.throws(() => inspect(data, noteId, other.id().toString()));
      assert.throws(() => inspect(data, noteId, account, other.id().toString()));
      assert.throws(() => inspect(data, noteId, account, expected, amount + 1n));
    }
    const wrongTag = new NoteTag((note.metadata().tag().asU32() ^ 1) >>> 0);
    const sender = note.metadata().sender();
    const invalidNotes = [
      new Note(note.assets(), new NoteMetadata(sender, NoteType.Private, wrongTag), note.recipient()),
      new Note(note.assets(), new NoteMetadata(sender, NoteType.Public, note.metadata().tag()), note.recipient()),
      Note.withAttachments(note.assets(), note.metadata(), note.recipient(), [new NoteAttachment()]),
    ];
    for (const invalid of invalidNotes) {
      const wrapped = NoteFile.fromInputNote(InputNote.authenticated(invalid, issued.inclusionProof()!));
      for (const data of [invalid.serialize(), wrapped.serialize()]) {
        assert.throws(() => inspect(Uint8Array.from(data), invalid.id().toString()));
      }
    }
    assert.throws(() => inspect(Uint8Array.from(NoteFile.fromNoteId(note.id()).serialize())));
    assert.throws(() => inspect(new Uint8Array(65_537)));
  });
  assert.ok(NoteFile.deserialize(original).noteId() == null);

  const accountFile = await issuer.accounts.export(recipient.id());
  async function openRecipient(chain: MidenClient) {
    const client = await MidenClient.createMock({ serializedMockChain: Uint8Array.from(await chain.serializeMockChain()) });
    t.after(() => client[Symbol.asyncDispose]());
    await client.syncChain();
    await client.accounts.import({ file: accountFile });
    return client;
  }
  const fresh = await openRecipient(issuer);
  let visible: FetchedNote[] = [];
  let lookups = 0, headers = 0;
  function receive(bytes: Uint8Array, options: { client?: MidenClient; recipientId?: string; faucetId?: string } = {}) {
    return importPrivateP2id(
      options.client ?? fresh,
      {
        async getNotesById(ids) {
          lookups++;
          assert.deepEqual(ids.map(id => id.toString()), [noteId]);
          return visible;
        },
        async getBlockHeaderByNumber(height) { headers++; assert.equal(height, header.blockNum()); return header; },
      },
      options.recipientId ?? recipient.id().toString(),
      options.faucetId ?? faucet.id().toString(),
      bytes, noteId, new AbortController().signal,
    );
  }

  const originalAsset = new FungibleAsset(faucet.id(), amount);
  const otherAsset = new FungibleAsset(other.id(), amount);
  const switched = bytesFor(new NoteAssets([otherAsset]));
  const twoFungibles = bytesFor(new NoteAssets([originalAsset, otherAsset]));
  const nftKey = new Word(new BigUint64Array([17n, 22n, other.id().suffix().asInt() | 1n, other.id().prefix().asInt()]));
  const nft = VaultAsset.nonFungible({ key: nftKey, value: new Word(new BigUint64Array([17n, 22n, 9n, 4n])) });
  const mixed = bytesFor(new NoteAssets([originalAsset, nft]));
  await assert.rejects(receive(original, { recipientId: other.id().toString() }), /does not target/);
  await assert.rejects(receive(original, { faucetId: other.id().toString() }));
  for (const file of [switched, twoFungibles, mixed]) await assert.rejects(receive(file));
  assert.equal(lookups, 0, 'a locally rejected file must not disclose the note ID to the RPC');
  assert.equal((await receive(original)).status, 'awaiting-inclusion');
  await t.test('an import requires exactly one row for the requested ID before reading a block', async t => {
    const sync = t.mock.method(fresh, 'syncChain');
    visible = [new FetchedNote(forFaucet(other.id().toString())!.id()!, note.metadata(), issued.inclusionProof()!)];
    await assert.rejects(receive(original), /does not match/i);
    visible = [issuerProof, new FetchedNote(note.id(), note.metadata(), issued.inclusionProof()!)];
    await assert.rejects(receive(original), /multiple notes/i);
    assert.equal(headers, 0);
    assert.equal(sync.mock.callCount(), 0);
    assert.equal(await fresh.notes.get(noteId), null);
  });
  await t.test('a proof for the other note in this block cannot leave an invalid record in the store', async t => {
    const imported = t.mock.method(fresh.notes, 'import');
    const otherProof = forFaucet(other.id().toString())!.inclusionProof()!;
    visible = [new FetchedNote(note.id(), note.metadata(), otherProof)];
    await assert.rejects(receive(original), /inclusion proof/i);
    visible = [issuerProof];
    const crossed = NoteFile.fromInputNote(InputNote.authenticated(note, otherProof));
    await assert.rejects(receive(Uint8Array.from(crossed.serialize())), /file.*inclusion proof/i);
    assert.equal(imported.mock.callCount(), 0);
    assert.equal(await fresh.notes.get(noteId), null);
  });
  visible = [issuerProof];
  await assert.rejects(receive(switched, { faucetId: other.id().toString() }), /on-chain commitment/);
  const changedAmount = bytesFor(new NoteAssets([new FungibleAsset(faucet.id(), 99n)]));
  await assert.rejects(receive(changedAmount), /on-chain commitment/);
  assert.equal((await fresh.notes.list()).length, 0, 'failed imports must leave no input note, including details-only records');

  await t.test('a stale local read cannot report another authenticated payment as this import', async t => {
    const neighbor = forFaucet(other.id().toString())!;
    assert.ok(neighbor.isAuthenticated());
    const lookup = t.mock.method(fresh.notes, 'get', async () => neighbor);
    await assert.rejects(receive(original), /different note ID/i);
    assert.equal(lookup.mock.callCount(), 1);
  });

  assert.deepEqual(await receive(original), { noteId, status: 'imported' });
  assert.equal((await receive(original)).status, 'imported');
  const committed = Uint8Array.from(NoteFile.fromInputNote(issued.toInputNote()).serialize());
  assert.equal((await receive(committed)).status, 'imported');
  assert.deepEqual((await fresh.notes.listAvailable({ account: recipient.id() })).map(record => record.id()?.toString()), [noteId]);
  await fresh.transactions.consume({ account: recipient.id(), notes: [noteId] });
  await t.test('a pending local claim leaves neither an available payment nor a final receipt', async () => {
    assert.equal((await fresh.notes.get(noteId))?.isProcessing(), true);
    assert.equal((await fresh.notes.listAvailable({ account: recipient.id() })).length, 0);
    await assert.rejects(receive(original), { code: 'account_busy' });
  });
  await fresh.proveBlock();
  await fresh.syncChain();
  assert.equal((await receive(original)).status, 'consumed');
  assert.equal((await fresh.notes.listAvailable({ account: recipient.id() })).length, 0);
  await assert.rejects(fresh.transactions.consume({ account: recipient.id(), notes: [noteId] }));
  assert.equal(await fresh.accounts.getBalance(recipient.id(), faucet.id()), amount);
  assert.equal(await fresh.accounts.getBalance(recipient.id(), other.id()), 0n);
  const laterDevice = await openRecipient(fresh);
  assert.equal((await receive(original, { client: laterDevice })).status, 'consumed');
  assert.equal((await laterDevice.notes.listAvailable({ account: recipient.id() })).length, 0);
});
