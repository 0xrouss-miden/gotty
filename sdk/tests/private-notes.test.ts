import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FaucetType, FetchedNote, FungibleAsset, MidenClient, NoteAssets, NoteDetails, NoteFile } from '@miden-sdk/miden-sdk';
import { importPrivateP2id } from '../src/miden/private-notes.ts';

test('a fresh recipient authenticates a details-only private note, imports it twice and claims it once', async t => {
  const issuer = await MidenClient.createMock();
  t.after(() => issuer[Symbol.asyncDispose]());
  await issuer.syncChain();
  const recipient = await issuer.accounts.create();
  const faucet = await issuer.accounts.create({ type: FaucetType.FungibleFaucet, symbol: 'TEST', decimals: 4, maxSupply: 9_999_999n });
  await issuer.transactions.mint({ account: faucet.id(), to: recipient.id(), amount: 100_000n, type: 'private' });
  await issuer.proveBlock();
  await issuer.syncChain();

  const [issued] = await issuer.notes.listAvailable({ account: recipient.id() });
  const note = issued.toNote();
  const noteId = note.id().toString();
  const issuerProof = new FetchedNote(note.id(), note.metadata(), issued.inclusionProof()!);
  const bytesFor = (assets: NoteAssets) => Uint8Array.from(
    NoteFile.fromExpectedNote(new NoteDetails(assets, note.recipient()), note.metadata().tag(), 0).serialize(),
  );
  const original = bytesFor(note.assets());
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
  const receive = (bytes: Uint8Array, recipientId = recipient.id().toString(), client = fresh) =>
    importPrivateP2id(client, { getNotesById: async ids => {
      assert.deepEqual(ids.map(id => id.toString()), [noteId]);
      return visible;
    } }, recipientId, faucet.id().toString(), bytes, noteId, new AbortController().signal);

  assert.equal((await receive(original)).status, 'awaiting-inclusion');
  await assert.rejects(receive(original, faucet.id().toString()), /does not target/);
  visible = [issuerProof];
  const changedAmount = bytesFor(new NoteAssets([new FungibleAsset(faucet.id(), 99n)]));
  await assert.rejects(receive(changedAmount), /on-chain commitment/);
  assert.ok(await fresh.notes.get(noteId) == null);

  assert.deepEqual(await receive(original), { noteId, status: 'imported' });
  assert.equal((await receive(original)).status, 'imported');
  const committed = Uint8Array.from(NoteFile.fromInputNote(issued.toInputNote()).serialize());
  assert.equal((await receive(committed)).status, 'imported');
  assert.deepEqual((await fresh.notes.listAvailable({ account: recipient.id() })).map(record => record.id()?.toString()), [noteId]);
  await fresh.transactions.consume({ account: recipient.id(), notes: [noteId] });
  await fresh.proveBlock();
  await fresh.syncChain();
  assert.equal((await receive(original)).status, 'consumed');
  assert.equal((await fresh.notes.listAvailable({ account: recipient.id() })).length, 0);
  const laterDevice = await openRecipient(fresh);
  assert.equal((await receive(original, recipient.id().toString(), laterDevice)).status, 'consumed');
  assert.equal((await laterDevice.notes.listAvailable({ account: recipient.id() })).length, 0);
});
