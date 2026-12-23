import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  AccountId, FaucetType, FetchedNote, MidenClient, NoteTag, NoteType, VaultAsset, Word, type NoteId,
} from '@miden-sdk/miden-sdk';
import { describeAsset, listFungibleNotes } from '../src/miden/account/assets.ts';
import { AccountState } from '../src/miden/account/state.ts';

test('vault entries retain issuer base units and complete, reconstructible NFT words', () => {
  const issuerId = '0x69817bcc6fb9f99127c2245f6979c5';
  const issuer = AccountId.fromHex(issuerId);
  const amount = 9_007_199_254_741_094n;
  assert.deepEqual(describeAsset(VaultAsset.fungible(issuer, amount)), { kind: 'fungible', issuerId, amount });

  const key = new Word(new BigUint64Array([17n, 22n, issuer.suffix().asInt() | 1n, issuer.prefix().asInt()]));
  const limbs = [17n, 22n, 18_014_398_509_481_985n, 4n];
  const asset = VaultAsset.nonFungible({ key, value: new Word(new BigUint64Array(limbs)) });
  const snapshot = describeAsset(asset);
  assert.equal(snapshot.kind, 'nonFungible');
  assert.equal(snapshot.issuerId, issuerId);
  const recovered = VaultAsset.nonFungible({ key: Word.fromHex(snapshot.vaultKey), value: Word.fromHex(snapshot.value) });
  assert.deepEqual(Array.from(recovered.intoWord().toU64s()), limbs);
  assert.equal(recovered.vaultKey().toHex(), key.toHex());
});

test('a new device opens during a slow search and finds only the payments its account can still claim', async t => {
  const chain = await MidenClient.createMock();
  t.after(() => chain[Symbol.asyncDispose]());
  const mine = async () => { await chain.proveBlock(); await chain.syncChain(); };
  await chain.syncChain();
  const payee = (await chain.accounts.create()).id(), accountId = payee.toString();
  const neighbor = (await chain.accounts.create()).id();
  const faucet = (await chain.accounts.create({ type: FaucetType.FungibleFaucet, symbol: 'TEST', decimals: 0, maxSupply: 100n })).id();
  for (const amount of [10n, 20n]) await chain.transactions.mint({ account: faucet, to: payee, amount, type: 'public' });
  await chain.transactions.mint({ account: faucet, to: neighbor, amount: 30n, type: 'public' });
  await chain.transactions.mint({ account: faucet, to: payee, amount: 40n, type: 'private' });
  await mine();
  // The node returns every note under the requested tag, so include the neighbor's note as a tag collision.
  const notes = [...await chain.notes.listAvailable({ account: payee }), ...await chain.notes.listAvailable({ account: neighbor })]
    .map(record => ({ note: record.toNote(), proof: record.inclusionProof()! }));
  assert.deepEqual(notes.map(({ note }) => note.assets().fungibleAssets()[0].amount()).sort(), [10n, 20n, 30n, 40n]);
  const paid = (amount: bigint) => notes.find(({ note }) => note.assets().fungibleAssets()[0].amount() === amount)!;
  await chain.notes.sendPrivate({ note: paid(40n).note, to: payee, inclusionProof: paid(40n).proof });
  await chain.transactions.consume({ account: payee, notes: [paid(10n).note.id().toString()] });
  await mine();

  const device = await MidenClient.createMock({
    serializedMockChain: Uint8Array.from(await chain.serializeMockChain()), serializedNoteTransport: await chain.serializeMockNoteTransportNode(),
  });
  t.after(() => device[Symbol.asyncDispose]());
  await device.syncChain();
  await device.accounts.import({ file: await chain.accounts.export(payee) });
  const spent = [paid(10n).note.nullifier().toHex()];
  let respond = () => {};
  // The node takes a while, then drops the first request.
  let answer: Promise<void> | undefined = new Promise((_, reject) => {
    const drop = () => { answer = undefined; reject(new Error('Unavailable')); };
    const late = setTimeout(drop, 10_000);
    respond = () => { clearTimeout(late); drop(); };
  });
  const rpc = {
    async syncNotes(from: number, to: number, tags: NoteTag[]) {
      await answer;
      assert.deepEqual([from, to], [0, await device.getSyncHeight()]);
      assert.deepEqual(tags.map(tag => tag.asU32()), [NoteTag.withAccountTarget(payee).asU32()]);
      return { notes: () => notes.map(({ note }) => ({ noteType: () => note.metadata().noteType(), noteId: () => note.id() })) };
    },
    async getNotesById(ids: NoteId[]) {
      return ids.map(id => {
        const { note, proof } = notes.find(entry => entry.note.id().toString() === id.toString())!;
        assert.equal(note.metadata().noteType(), NoteType.Public, 'a private note ID never leaves this device');
        return new FetchedNote(note.id(), note.metadata(), proof, note);
      });
    },
    async getNullifierCommitHeights(nullifiers: Word[]) {
      const height = await device.getSyncHeight();
      return nullifiers.filter(value => spent.includes(value.toHex())).map(value => ({ nullifier: () => value, blockNum: () => height }));
    },
  };
  const host = new AbortController();
  const account = { accountId, account: (await device.accounts.get(payee))!, guardianCommitment: spent[0] };
  const authority = { signal: host.signal, assertActive: () => host.signal.throwIfAborted() };
  const state = new AccountState({ account, authority, client: device, rpc } as unknown as ConstructorParameters<typeof AccountState>[0]);
  assert.equal(await state.importFoundNotes(), true, 'a new account has no earlier payments');

  const started = performance.now();
  await state.recoverPublicNotes();
  assert.ok(performance.now() - started < 5_000, 'the account opens without the search');
  assert.equal(await state.importFoundNotes(), false);
  assert.deepEqual((await listFungibleNotes(device, accountId)).map(note => note.amount), [40n], 'the mailbox does not wait either');

  respond();
  for (let tries = 0; !await state.importFoundNotes(); tries++) {
    assert.ok(tries < 1_000, 'the search ends once the node answers');
    await new Promise(resolve => { setTimeout(resolve, 5); });
  }
  assert.deepEqual((await listFungibleNotes(device, accountId)).sort((a, b) => Number(a.amount - b.amount)),
    ([[20n, 'public'], [40n, 'private']] as const).map(([amount, visibility]) => (
      { id: paid(amount).note.id().toString(), sender: faucet.toString(), faucetId: faucet.toString(), amount, visibility })));
  assert.equal((await device.notes.list()).length, 2, 'spent notes and notes for other accounts stay out');

  host.abort(new Error('Session ended'));
  await assert.rejects(state.recoverPublicNotes(), /Session ended/);
});
