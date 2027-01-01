import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  Felt, FeltArray, FetchedNote, FungibleAsset, InputNote, Note, NoteAssets, NoteAttachment, NoteDetails, NoteFile,
  NoteMetadata, NoteRecipient, NoteScript, NoteStorage, NoteTag, NoteType, OutputNote, RpcClient,
} from '@miden-sdk/miden-sdk';
import {
  buildConsumeNotesTransactionRequestFromNotes, executeForSummaryAtTip,
} from '@openzeppelin/miden-multisig-client';
import { inspectCheckoutSwap } from '../src/miden/swaps/checkout.ts';
import { authenticateSwapOffer, reviewSwapEffects } from '../src/miden/swaps/offer.ts';
import type { SwapFillOptions } from '../src/miden/swaps/types.ts';
import { createSwapChain } from './helpers/swap-fixture.ts';

test('a fresh Guardian account reviews and fills a private standard SWAP', async t => {
  const {
    accountFile, accountId, advance, bare, chain, consume, expectedReturn, full, header, maker, makerReturn, network,
    note, noteId, offeredToken, openDevice, options, otherProof, otherToken, pay, proof, receive, requestedToken,
    rpcNote, secondId, services, tagged, taker,
  } = await createSwapChain(t);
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
    return authenticateSwapOffer(device, rpc, services, accountId,
      { noteBytes: Uint8Array.from(bytes), noteId: id, confirmDisclosure }, new AbortController().signal);
  }

  await t.test('offline checkout binds the offer, price and private return before the host can approve', () => {
    const makerId = maker.id().toString(), returnId = expectedReturn.id().toString();
    const changedPrice = new NoteAssets([new FungibleAsset(requestedToken.id(), pay.amount + 1n)]);
    const wrongReturn = new Note(changedPrice, expectedReturn.metadata(), expectedReturn.recipient()).id().toString();
    const anotherPayer = new Note(expectedReturn.assets(), new NoteMetadata(maker.id(), NoteType.Private, makerReturn.tag),
      expectedReturn.recipient()).id().toString();
    for (const source of [full, tagged, bare]) {
      const bytes = Uint8Array.from(source);
      const inspected = inspectCheckoutSwap(bytes, noteId, accountId, 'testnet');
      bytes.fill(0);
      assert.deepEqual(inspected.pay, pay);
      assert.deepEqual(inspected.receive, receive);
      assert.ok(inspected.verifyReturn(makerId, returnId));
      assert.equal(inspected.verifyReturn(accountId, returnId), false);
      assert.equal(inspected.verifyReturn(makerId, anotherPayer), false);
      assert.equal(inspected.verifyReturn(makerId, wrongReturn), false);
      assert.equal(inspected.verifyReturn('invalid', returnId), false);
      const extra = Uint8Array.from([...source, 0xa2, 0x06, 0x03, 1, 2, 3]);
      assert.throws(() => inspectCheckoutSwap(extra, noteId, accountId, 'testnet'), /canonical encoding/i);
    }
    // Expected files omit the maker. Substituting either the registered offer or its price must fail when that maker becomes known.
    const changedOffer = NoteFile.fromExpectedNote(new NoteDetails(new NoteAssets([new FungibleAsset(offeredToken.id(), receive.amount + 1n)]),
      note.recipient()), note.metadata().tag(), 0);
    const alteredPrice = inspectCheckoutSwap(changedOffer.serialize(), noteId, accountId, 'testnet');
    assert.equal(alteredPrice.receive.amount, receive.amount + 1n);
    assert.equal(alteredPrice.verifyReturn(makerId, returnId), false);
    assert.equal(inspectCheckoutSwap(tagged, secondId, accountId, 'testnet').verifyReturn(makerId, returnId), false);
    assert.throws(() => inspectCheckoutSwap(full, secondId, accountId, 'testnet'), /offer ID/i);
    assert.throws(() => inspectCheckoutSwap(NoteFile.fromNoteId(note.id()).serialize(), noteId, accountId, 'testnet'), /no offer details/i);
    assert.throws(() => inspectCheckoutSwap(NoteFile.fromOutputNote(OutputNote.full(expectedReturn)).serialize(), returnId, accountId, 'testnet'), /standard SWAP/i);
    const wrongTag = new NoteTag((note.metadata().tag().asU32() ^ 1) >>> 0);
    const badHint = NoteFile.fromExpectedNote(new NoteDetails(note.assets(), note.recipient()), wrongTag, 0).serialize();
    assert.throws(() => inspectCheckoutSwap(badHint, noteId, accountId, 'testnet'), /file tag/i);
    const attached = Note.withAttachments(note.assets(), note.metadata(), note.recipient(), [new NoteAttachment()]);
    const attachedId = attached.id().toString();
    for (const [invalid, reason] of [
      [attached, /metadata/i],
      [new Note(note.assets(), new NoteMetadata(maker.id(), NoteType.Public, note.metadata().tag()), note.recipient()), /metadata/i],
      [new Note(note.assets(), new NoteMetadata(maker.id(), NoteType.Private, wrongTag), note.recipient()), /metadata/i],
      [new Note(note.assets(), new NoteMetadata(taker.id(), NoteType.Private, note.metadata().tag()), note.recipient()), /target the maker/i],
    ] as const) {
      const wrapped = NoteFile.fromInputNote(InputNote.authenticated(invalid, proof)).serialize();
      assert.throws(() => inspectCheckoutSwap(wrapped, invalid.id().toString(), accountId, 'testnet'), reason);
    }
    assert.equal(inspectCheckoutSwap(tagged, attachedId, accountId, 'testnet').verifyReturn(makerId, returnId), false);
  });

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

  await t.test('direct fills reject discarded fields before disclosure, just like checkout', async () => {
    const confirm = t.mock.fn(() => true);
    await assert.rejects(prepare(full, confirm, noteId.slice(2)), /original swap note ID/i);
    await assert.rejects(prepare(new Uint8Array(), confirm), /original swap note file/i);
    for (const source of [full, tagged, bare]) {
      const extended = Uint8Array.from([...source, 0xa2, 0x06, 0x03, 1, 2, 3]);
      assert.deepEqual(Uint8Array.from(NoteFile.deserialize(extended).serialize()), Uint8Array.from(source));
      await assert.rejects(prepare(extended, confirm), /canonical encoding/i);
    }
    assert.deepEqual([confirm.mock.callCount(), lookups, headers, syncs.mock.callCount()], [0, 0, 0, 0]);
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
      [NoteFile.fromNoteId(note.id()).serialize(), noteId, /no offer details/i],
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

  await t.test('empty and ambiguous responses stop the fill before any block lookup or import', async t => {
    const lookup = t.mock.method(rpc, 'getNotesById', async (): Promise<FetchedNote[]> => []);
    await assert.rejects(prepare(full, () => true), /not been included/i);
    lookup.mock.mockImplementationOnce(async () => [rpcNote, new FetchedNote(note.id(), note.metadata(), otherProof)]);
    await assert.rejects(prepare(tagged, () => true), /on-chain offer/i);
    assert.deepEqual([headers, syncs.mock.callCount()], [0, 0]);
  });

  await t.test('a changed amount and a genuine proof for the adjacent leaf cannot authenticate the file', async () => {
    const assets = new NoteAssets([new FungibleAsset(offeredToken.id(), receive.amount + 1n)]);
    const changed = NoteFile.fromExpectedNote(new NoteDetails(assets, note.recipient()), note.metadata().tag(), 0);
    await assert.rejects(prepare(changed.serialize(), () => true), /commitment/i);
    visible = new FetchedNote(note.id(), note.metadata(), otherProof);
    await assert.rejects(prepare(tagged, () => true), /proof/i);
    visible = rpcNote;
    const crossed = NoteFile.fromInputNote(InputNote.authenticated(note, otherProof)).serialize();
    await assert.rejects(prepare(crossed, () => true), /file.*inclusion proof/i);
    assert.equal(syncs.mock.callCount(), 0);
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
