import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  AdviceMap, AuthSecretKey, FaucetType, Felt, FeltArray, FetchedNote, FungibleAsset, InputNote,
  MidenClient, Note, NoteAssets, NoteDetails, NoteFile, NoteMetadata, NoteRecipient, NoteScript,
  NoteStorage, NoteType, OutputNote, Poseidon2, TransactionSummary, type AccountFile, type RpcClient,
} from '@miden-sdk/miden-sdk';
import {
  buildConsumeNotesTransactionRequestFromNotes, createMultisigAccount, executeForSummaryAtTip, requestBoundBlockNum,
} from '@openzeppelin/miden-multisig-client';
import { prepareSwapOffer, reviewSwapEffects } from '../src/miden/swap.ts';
import type { SwapFillOptions } from '../src/miden/types.ts';

test('a fresh Guardian account reviews and fills a private standard SWAP', async t => {
  const chain = await MidenClient.createMock();
  t.after(() => chain[Symbol.asyncDispose]());
  async function advance(client: MidenClient) {
    await client.proveBlock();
    await client.syncChain();
  }
  await chain.syncChain();
  const owner = AuthSecretKey.ecdsaWithRNG(), guardian = AuthSecretKey.ecdsaWithRNG();
  const { account: taker } = await createMultisigAccount(chain, {
    threshold: 1, signerCommitments: [owner.publicKey().toCommitment().toHex()],
    guardianCommitment: guardian.publicKey().toCommitment().toHex(), signatureScheme: 'ecdsa', storageMode: 'private',
  });
  const accountId = taker.id().toString();
  const maker = await chain.accounts.create();
  const tokenConfig = { type: FaucetType.FungibleFaucet, symbol: 'SAME', decimals: 2, maxSupply: 999_999n } as const;
  const offeredToken = await chain.accounts.create(tokenConfig);
  const requestedToken = await chain.accounts.create(tokenConfig);
  const otherToken = await chain.accounts.create(tokenConfig);
  const receive = { faucetId: offeredToken.id().toString(), amount: 10n };
  const pay = { faucetId: requestedToken.id().toString(), amount: 25n };
  const options = { accountId, approvalExpirationDelta: 40 };

  // Both approvals belong to this in-memory chain. Rebuild with the salt and block of the reviewed summary.
  async function consume(client: MidenClient, note: Note, check?: (summary: TransactionSummary) => void) {
    const { request, salt } = await buildConsumeNotesTransactionRequestFromNotes(client, [note], options);
    const summary = await executeForSummaryAtTip(client, accountId, request);
    check?.(TransactionSummary.deserialize(summary.serialize()));
    const commitment = summary.toCommitment();
    const advice = new AdviceMap();
    for (const key of [owner, guardian]) {
      const index = Poseidon2.hashElements(new FeltArray([...key.publicKey().toCommitment().toFelts(), ...commitment.toFelts()]));
      advice.insert(index, new FeltArray(key.sign(commitment).toPreparedSignature(commitment)));
    }
    const signed = await buildConsumeNotesTransactionRequestFromNotes(client, [note], {
      ...options, salt, boundBlockNum: requestBoundBlockNum(request), signatureAdviceMap: advice,
    });
    await client.transactions.submit(taker.id(), signed.request);
    await advance(client);
  }

  await chain.transactions.mint({ account: offeredToken.id(), to: maker.id(), amount: 100n, type: 'private' });
  await chain.transactions.mint({ account: requestedToken.id(), to: taker.id(), amount: 100n, type: 'private' });
  await advance(chain);
  const [makerFunds] = await chain.notes.listAvailable({ account: maker.id() });
  const [takerFunds] = await chain.notes.listAvailable({ account: taker.id() });
  await chain.transactions.consume({ account: maker.id(), notes: [makerFunds.id()!.toString()] });
  await advance(chain);
  await consume(chain, takerFunds.toNote());

  const tx = await chain.transactions.swap({
    account: maker.id(), type: 'private', paybackType: 'private',
    offer: { token: offeredToken.id(), amount: receive.amount }, request: { token: requestedToken.id(), amount: pay.amount },
  });
  const note = tx.result.executedTransaction().userOutputNotes()[0].intoFull()!;
  const noteId = note.id().toString();
  const [makerReturn] = tx.result.futureNotes();
  // A second genuine leaf in the same block distinguishes a correct proof from merely a matching height.
  const second = await chain.transactions.mint({ account: offeredToken.id(), to: maker.id(), amount: 1n, type: 'private' });
  await advance(chain);
  const record = (await chain.notes.get(noteId))!;
  const proof = record.inclusionProof()!;
  const secondId = second.result.executedTransaction().userOutputNotes()[0].id().toString();
  const otherProof = (await chain.notes.get(secondId))!.inclusionProof()!;
  const { request } = await buildConsumeNotesTransactionRequestFromNotes(chain, [note], options);
  const header = (await chain.transactions.captureAnchor(request)).blockHeader();
  assert.equal(otherProof.location().blockNum(), header.blockNum());
  assert.notEqual(otherProof.location().blockNoteTreeIndex(), proof.location().blockNoteTreeIndex());
  const rpcNote = new FetchedNote(note.id(), note.metadata(), proof);
  const network = { guardianUrl: 'https://guardian.invalid', rpcUrl: 'https://rpc.invalid',
    proverUrl: 'https://prover.invalid', tokenId: pay.faucetId };
  async function openDevice(source: MidenClient, file: AccountFile) {
    const client = await MidenClient.createMock({ serializedMockChain: Uint8Array.from(await source.serializeMockChain()) });
    t.after(() => client[Symbol.asyncDispose]());
    await client.syncChain();
    await client.accounts.import({ file });
    return client;
  }
  const accountFile = await chain.accounts.export(taker.id());
  const fresh = await openDevice(chain, accountFile);
  assert.equal(await fresh.notes.get(noteId), null);
  const untracked = await buildConsumeNotesTransactionRequestFromNotes(fresh, [note], options);
  const unauthenticated = await executeForSummaryAtTip(fresh, accountId, untracked.request);
  assert.ok(!unauthenticated.inputNotes().getNote(0).proof());

  const syncs = t.mock.method(fresh, 'syncChain');
  let lookups = 0, headers = 0;
  let visible = rpcNote;
  const rpc: Pick<RpcClient, 'getNotesById' | 'getBlockHeaderByNumber'> = {
    async getNotesById(ids) {
      lookups++;
      assert.deepEqual(ids.map(id => id.toString()), [noteId]);
      return [visible];
    },
    async getBlockHeaderByNumber(height) {
      headers++;
      assert.equal(height, header.blockNum());
      return header;
    },
  };
  function prepare(bytes: Uint8Array, confirmDisclosure: SwapFillOptions['confirmDisclosure'], id = noteId, device = fresh) {
    return prepareSwapOffer(device, rpc, network, accountId,
      { noteBytes: Uint8Array.from(bytes), noteId: id, confirmDisclosure }, new AbortController().signal);
  }
  const full = NoteFile.fromInputNote(record.toInputNote()).serialize();
  const tagged = NoteFile.fromOutputNote(OutputNote.full(note)).serialize();
  const bare = NoteFile.fromNoteDetails(new NoteDetails(note.assets(), note.recipient())).serialize();
  const expectedReturn = new Note(makerReturn.noteDetails.assets(),
    new NoteMetadata(taker.id(), NoteType.Private, makerReturn.tag), makerReturn.noteDetails.recipient());

  await t.test('disclosure can decline the quoted terms before any note lookup or local import', async () => {
    let prompted = 0;
    await assert.rejects(prepare(tagged, details => {
      prompted++;
      assert.deepEqual(details, {
        action: 'swap-fill', accountId, noteId, pay, receive,
        guardian: { url: network.guardianUrl, receives: 'full-input-note' },
        rpc: { url: network.rpcUrl, receives: 'sync-queries-and-proven-transaction', noteLookup: 'input-note-id' },
        prover: { url: network.proverUrl, receives: 'transaction-witness' }, validators: { receives: 'transaction-inputs' },
      });
      return false;
    }), /permission/i);
    assert.deepEqual([prompted, lookups, headers, syncs.mock.callCount()], [1, 0, 0, 0]);
    assert.equal(await fresh.notes.get(noteId), null);
  });

  await t.test('an ID, a public note or a return redirected under the maker tag is rejected locally', async () => {
    const fullFile = (n: Note) => NoteFile.fromInputNote(InputNote.authenticated(n, proof)).serialize();
    const publicOffer = new Note(note.assets(), new NoteMetadata(maker.id(), NoteType.Public, note.metadata().tag()), note.recipient());
    const switchedIssuer = new Note(new NoteAssets([new FungibleAsset(otherToken.id(), receive.amount)]),
      note.metadata(), note.recipient());
    const slots = note.recipient().storage().items();
    const wrongTarget = new NoteRecipient(makerReturn.noteDetails.recipient().serialNum(), NoteScript.p2id(),
      new NoteStorage(new FeltArray([taker.id().suffix(), taker.id().prefix(), new Felt(0n), new Felt(0n)])));
    const wrongSlots = [...slots.slice(0, 8), ...wrongTarget.digest().toFelts(), ...slots.slice(12)];
    const recipient = new NoteRecipient(note.recipient().serialNum(), NoteScript.swap(), new NoteStorage(new FeltArray(wrongSlots)));
    const redirected = new Note(note.assets(), note.metadata(), recipient);
    const publicSlots = [...slots];
    publicSlots[12] = new Felt(BigInt(NoteType.Public));
    const publicReturn = new Note(note.assets(), note.metadata(),
      new NoteRecipient(note.recipient().serialNum(), NoteScript.swap(), new NoteStorage(new FeltArray(publicSlots))));
    let prompts = 0;
    for (const [bytes, id, reason] of [
      [NoteFile.fromNoteId(note.id()).serialize(), noteId, /no swap offer details/i],
      [fullFile(switchedIssuer), noteId, /offer ID or metadata/i],
      [fullFile(publicOffer), publicOffer.id().toString(), /offer ID or metadata/i],
      [fullFile(redirected), redirected.id().toString(), /does not target the maker/i],
      [fullFile(publicReturn), publicReturn.id().toString(), /private return note/i],
    ] as const) {
      await assert.rejects(prepare(bytes, () => { prompts++; return true; }, id), reason);
    }
    assert.deepEqual([prompts, lookups, headers, syncs.mock.callCount()], [0, 0, 0, 0]);
    assert.equal(await fresh.notes.get(noteId), null);
  });

  await t.test('a changed amount and a genuine proof for the adjacent leaf cannot authenticate the file', async () => {
    const assets = new NoteAssets([new FungibleAsset(offeredToken.id(), receive.amount + 1n)]);
    const changed = NoteFile.fromExpectedNote(new NoteDetails(assets, note.recipient()), note.metadata().tag(), 0);
    await assert.rejects(prepare(changed.serialize(), () => true), /commitment/i);
    visible = new FetchedNote(note.id(), note.metadata(), otherProof);
    await assert.rejects(prepare(tagged, () => true), /proof/i);
    visible = rpcNote;
    assert.equal(await fresh.notes.get(noteId), null);
  });

  await t.test('both file kinds bind an authenticated fill to the maker’s private return and the two vault changes', async () => {
    const location = proof.location();
    const expected = { noteId, makerId: maker.id().toString(), pay, receive, paybackNoteId: expectedReturn.id().toString(),
      inclusion: { block: location.blockNum(), index: location.blockNoteTreeIndex() } };
    for (const bytes of [bare, tagged]) {
      const device = await openDevice(chain, accountFile);
      assert.deepEqual(await prepare(bytes, () => true, noteId, device), expected);
      assert.ok((await device.notes.get(noteId))?.isAuthenticated());
    }
    const offer = await prepare(full, () => true);
    assert.deepEqual(offer, expected);
    const imported = (await fresh.notes.get(noteId))!;
    assert.ok(imported.isAuthenticated());
    assert.throws(() => reviewSwapEffects(unauthenticated, accountId, pay.faucetId, offer));
    await consume(fresh, imported.toNote(), summary => {
      const [actual] = summary.outputNotes().notes();
      assert.ok(actual.intoFull() == null);
      assert.equal(actual.id().toString(), expected.paybackNoteId);
      assert.equal(reviewSwapEffects(summary, accountId, pay.faucetId, offer), 0n);
      const wrongReturn = new Note(new NoteAssets([new FungibleAsset(offeredToken.id(), pay.amount)]),
        expectedReturn.metadata(), expectedReturn.recipient());
      for (const changes of [
        { paybackNoteId: wrongReturn.id().toString() }, { pay: { ...pay, amount: pay.amount - 1n } },
        { receive: { faucetId: otherToken.id().toString(), amount: receive.amount } },
        { inclusion: { ...expected.inclusion, index: otherProof.location().blockNoteTreeIndex() } },
      ]) assert.throws(() => reviewSwapEffects(summary, accountId, pay.faucetId, { ...offer, ...changes }));
    });
    assert.equal(await fresh.accounts.getBalance(taker.id(), offeredToken.id()), receive.amount);
    assert.equal(await fresh.accounts.getBalance(taker.id(), requestedToken.id()), 100n - pay.amount);
    await assert.rejects(prepare(full, () => true), /already been filled/i);

    const makerDevice = await openDevice(fresh, await chain.accounts.export(maker.id()));
    await makerDevice.notes.import(NoteFile.fromExpectedNote(makerReturn.noteDetails, makerReturn.tag, expected.inclusion.block));
    await makerDevice.syncChain();
    assert.ok((await makerDevice.notes.get(offer.paybackNoteId))?.isAuthenticated());
    await makerDevice.transactions.consume({ account: maker.id(), notes: [offer.paybackNoteId] });
    await advance(makerDevice);
    assert.equal(await makerDevice.accounts.getBalance(maker.id(), requestedToken.id()), pay.amount);
  });
});
