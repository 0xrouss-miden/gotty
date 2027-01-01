import assert from 'node:assert/strict';
import { test } from 'node:test';
import { IDBFactory } from 'fake-indexeddb';
import {
  FetchedNote, InputNote, MidenClient, Note, NoteDetails, NoteFile, NoteInclusionProof, NoteMetadata, NoteRecipient, NoteTag,
  NoteType, RpcClient, TransactionId, Word, type NoteId,
} from '@miden-sdk/miden-sdk';
import { buildP2idTransactionRequest, EcdsaSigner, executeForSummaryAtTip } from '@openzeppelin/miden-multisig-client';
import { GuardianHttpError, type ExecutionDelta } from '@openzeppelin/guardian-client';
import type { MidenSession, PrivateNoteFile } from '@gotty/miden';
import { MidenPilotWallet } from '@gotty/miden/miden';
import { listFungibleNotes } from '../src/miden/account/assets.ts';
import { privateDelivery, privateSendFingerprint } from '../src/dapp/delivery.ts';
import { privatePaymentDigest } from '../src/dapp/delivery-digest.ts';
import { createPaymentJournal } from '../src/dapp/journal.ts';
import { createPrivatePaymentOutbox } from '../src/dapp/outbox.ts';
import { transactionIdFromDelta } from '../src/miden/transactions/id.ts';
import type { OperationHandle } from '../src/miden/operation-recovery/types.ts';
import { createGuardianFixture } from './helpers/guardian-fixture.ts';
import { useLocalProver } from './helpers/native-execution.ts';

test('a fresh payer session proves delivery of exactly its funded P2ID backup', async t => {
  const {
    accountFile, accountId, advance, chain, commitment, drafts, guardian, guardianApi, maker, network, noteId, now,
    offeredToken, openDevice, otherProof, owner, pay, request, session, taker,
  } = await createGuardianFixture(t);

  t.mock.method(guardianApi, 'getDeltaHistory', async () => ({ entries: [] }));
  const local = await openDevice(chain, accountFile);
  const create = t.mock.method(MidenClient, 'create', async () => local);
  const payer = new EcdsaSigner(owner);
  const sign = t.mock.method(payer, 'signCommitment');
  const checkpoints: OperationHandle[] = [];
  const config = { ...network, tokenId: session.tokenId };
  const first = await MidenPilotWallet.open(config, payer, () => {}, undefined,
    { onOperationUpdate: handle => { checkpoints.push(handle); } });
  t.after(() => first.close());
  let file!: PrivateNoteFile;
  const options = { to: maker.id().toString(), faucetId: pay.faucetId, amount: 6n, visibility: 'private' as const,
    reusePendingProposal: false, confirmDisclosure: () => true, saveNoteFile: async (saved: PrivateNoteFile) => { file = structuredClone(saved); } };
  const gate = new AbortController();
  const preflight = t.mock.method(guardianApi, 'getCanonicalNonce', async () => {
    gate.abort();
    return { accountId, nonce: Number(taker.nonce().asInt()), commitment };
  });
  await assert.rejects(first.prepareSend({ ...options, signal: gate.signal }), { name: 'AbortError' });
  await first.getHistory();
  preflight.mock.restore();
  assert.equal(sign.mock.callCount(), 0);

  const review = await first.prepareSend({ ...options, signal: new AbortController().signal });
  const ack = new EcdsaSigner(guardian);
  t.mock.method(guardianApi, 'pushDelta', async (delta: ExecutionDelta) => ({ accountId, nonce: delta.nonce,
    ackScheme: 'ecdsa', ackPubkey: ack.publicKey, ackSig: await ack.signCommitment(review.id) }));
  useLocalProver(t, local);
  const reference = (await local.transactions.captureAnchor(request)).blockHeader();
  await first.authorize(review.id);
  await local.notes.import(NoteFile.deserialize(file.bytes));
  await advance(local);
  const mined = Uint8Array.from(await local.serializeMockChain());
  const [minimal, enriched] = checkpoints;
  assert.equal(reference.blockNum(), minimal.scanFrom);
  assert.equal(minimal.txId, undefined);
  const tx = (await local.transactions.list()).find(item => item.id().toHex() === enriched.txId)!;
  const output = (await local.notes.get(file.noteId))!;
  assert.ok(output?.inclusionProof(), 'The real MockChain output must be included');
  const details = NoteFile.deserialize(file.bytes).noteDetails()!;
  const metadata = new NoteMetadata(taker.id(), NoteType.Private, NoteTag.withAccountTarget(maker.id()));
  const created = new Note(details.assets(), metadata, details.recipient());
  const full = { ...file, bytes: Uint8Array.from(NoteFile.fromInputNote(InputNote.authenticated(created, output.inclusionProof()!)).serialize()) };
  const includedBlock = tx.transactionStatus().getBlockNum()!;
  assert.equal(output.inclusionProof()!.location().blockNum(), includedBlock);
  const blockHeader = (await local.transactions.captureAnchor(request)).blockHeader();
  assert.equal(blockHeader.blockNum(), includedBlock);
  const canonical = { ...drafts.get(review.id)!, newCommitment: tx.finalAccountState().toHex(), status: { status: 'canonical' as const, timestamp: now } };
  const activeRead = t.mock.method(guardianApi, 'getDelta', async () => canonical);
  const rpc = RpcClient.prototype;
  t.mock.method(rpc, 'getNotesById', () => assert.fail('A delivery receipt does not disclose the note ID to the RPC'));
  t.mock.method(rpc, 'getNullifierCommitHeight', () => assert.fail('The payer does not look up the recipient’s spend'));
  const headers = t.mock.method(rpc, 'getBlockHeaderByNumber', async (block?: number) => {
    if (block === minimal.scanFrom) return reference;
    assert.ok(block === undefined || block === includedBlock);
    return blockHeader;
  });
  const scans = t.mock.method(rpc, 'syncTransactions', async (from: number, to: number, accounts: Array<ReturnType<typeof taker.id>>) => {
    assert.ok(from >= minimal.scanFrom && from <= to && to <= includedBlock);
    assert.deepEqual(accounts.map(a => a.toString()), [accountId]);
    return to < includedBlock ? [] : [{ id: () => tx.id(), accountId: () => tx.accountId(), blockNum: () => includedBlock }];
  });
  const expected = { txId: enriched.txId, block: includedBlock, noteId: file.noteId };
  const decline = { ...options, signal: new AbortController().signal, confirmDisclosure: () => false };
  await assert.rejects(first.prepareSend(decline), { code: 'account_busy' });
  assert.deepEqual(await first.getPrivateSendReceipt({ operation: minimal, file }), expected);
  await assert.rejects(first.prepareSend(decline), /permission/i);
  const priorReads = activeRead.mock.callCount(), priorScans = scans.mock.callCount();
  await first.close();
  const next = await openDevice(chain, accountFile);
  create.mock.mockImplementation(async () => next);
  const second: MidenSession = await MidenPilotWallet.open(config, payer, () => {});
  t.after(() => second.close());
  // A caller-bound recovery rebuilds the exact saved output locally. The fresh RPC rejects note-ID lookups.
  const reopened = await second.prepareSend({ ...options, reusePendingProposal: true, signal: new AbortController().signal });
  assert.equal(reopened.id, review.id);
  second.cancelReview(reopened.id);
  const lookup = (backup = file, operation = minimal) => second.getPrivateSendReceipt({ file: backup, operation });
  for (const altered of [
    { ...file, proposalId: noteId }, { ...file, recipientId: accountId }, { ...file, senderId: maker.id().toString() },
    { ...file, faucetId: offeredToken.id().toString() }, { ...file, amount: file.amount + 1n },
    { ...file, bytes: Uint8Array.from([...file.bytes, 0]) }, { ...file, bytes: new Uint8Array(65_537) },
  ]) await assert.rejects(lookup(altered));
  assert.equal(activeRead.mock.callCount(), priorReads);
  activeRead.mock.mockImplementationOnce(async () => ({ ...canonical, newCommitment: undefined }));
  assert.equal(await lookup(), null);
  activeRead.mock.mockImplementationOnce(async () => ({ ...canonical, status: { status: 'candidate' as const, timestamp: now } }));
  assert.equal(await lookup(), null);
  activeRead.mock.mockImplementationOnce(async () => { throw new Error('Delta temporarily unavailable'); });
  await assert.rejects(lookup(), /temporarily unavailable/);

  const other = new Note(details.assets(), metadata, new NoteRecipient(Word.fromHex(noteId), details.recipient().script(), details.recipient().storage()));
  const otherFile = NoteFile.fromExpectedNote(new NoteDetails(other.assets(), other.recipient()), metadata.tag(), minimal.scanFrom);
  assert.equal(await lookup({ ...file, noteId: other.id().toString(), bytes: Uint8Array.from(otherFile.serialize()) }), null);
  assert.equal(await lookup(file, { ...enriched, txId: noteId }), null);
  assert.notEqual(reference.commitment().toHex(), blockHeader.commitment().toHex());
  t.mock.method(blockHeader, 'blockNum', () => minimal.scanFrom, { times: 1 });
  headers.mock.mockImplementationOnce(async () => blockHeader);
  assert.equal(await lookup(), null);
  assert.equal(scans.mock.callCount(), priorScans);
  scans.mock.mockImplementationOnce(async () => [{ id: () => tx.id(), accountId: () => tx.accountId(), blockNum: () => minimal.scanFrom }]);
  assert.equal(await lookup(), null);
  scans.mock.mockImplementationOnce(async () => [{ id: () => tx.id(), accountId: () => tx.accountId(), blockNum: () => includedBlock + 1 }]);
  assert.equal(await lookup(), null);
  scans.mock.mockImplementationOnce(async () => []);
  assert.equal(await lookup(), null);
  for (const proof of [otherProof, NoteInclusionProof.mockAtBlock(includedBlock)]) {
    const wrongProof = NoteFile.fromInputNote(InputNote.authenticated(created, proof));
    assert.equal(await lookup({ ...file, bytes: Uint8Array.from(wrongProof.serialize()) }), null);
  }
  const mutable = { ...file, bytes: file.bytes.slice() };
  const waiting = lookup(mutable);
  mutable.bytes.fill(0);
  assert.deepEqual(await waiting, expected);
  assert.deepEqual(await lookup(full, enriched), expected);
  assert.deepEqual(scans.mock.calls.at(-1)!.arguments.slice(0, 2), [includedBlock, includedBlock]);

  await t.test('a restored merchant file needs fresh delivery consent, never a new spending signature', async t => {
    globalThis.indexedDB = new IDBFactory();
    assert.equal(minimal.network, 'testnet');
    const key = { network: minimal.network, accountId, origin: 'https://merchant.example', requestId: 'original' };
    const { recipientId, faucetId, amount, noteId, bytes } = file;
    const fingerprint = await privateSendFingerprint(key, recipientId, faucetId, amount);
    const outbox = createPrivatePaymentOutbox();
    await outbox.save({ key, operation: minimal, fingerprint, file }, second.signal);
    const consent = t.mock.fn(() => true);
    const grant = () => privateDelivery({ recipientId, outbox: createPrivatePaymentOutbox(), confirmDelivery: consent },
      second, createPaymentJournal(), second.signal, () => second.signal.throwIfAborted());
    const delivery = grant();
    const digest = await privatePaymentDigest(bytes);
    assert.deepEqual(await delivery.existing(key), { status: 'included', txId: enriched.txId, block: includedBlock });
    assert.equal(consent.mock.callCount(), 0);
    assert.deepEqual(await delivery.acknowledge(key, noteId, digest), { state: 'unavailable' });
    const release = delivery.file(key);
    assert.equal(delivery.file(key), release);
    assert.throws(() => delivery.file({ ...key, requestId: 'another' }), { code: 'busy' });
    assert.deepEqual(await release, { state: 'ready', noteId, noteBytes: Buffer.from(bytes).toString('base64') });
    assert.equal(consent.mock.callCount(), 1);
    assert.deepEqual(await delivery.acknowledge(key, noteId, 'wrong'), { state: 'unavailable' });
    assert.deepEqual(await grant().acknowledge(key, noteId, digest), { state: 'unavailable' });
    assert.equal((await outbox.get(key))?.acknowledged, undefined);
    assert.deepEqual(await delivery.acknowledge(key, noteId, digest), { state: 'acknowledged' });
    assert.equal((await outbox.get(key))?.acknowledged, true);
    consent.mock.mockImplementation(() => false);
    await assert.rejects(grant().file(key), { code: 'denied' });
    assert.equal(sign.mock.callCount(), 1);
  });

  await t.test('a device without the saved file rebuilds the same bytes from Guardian', async () => {
    const payment = { nonce: minimal.nonce, noteId: file.noteId };
    const { faucetId, amount, ...saved } = file;
    const rebuilt = await second.getPrivateNoteFile({ ...payment, noteId: '0x' + file.noteId.slice(2).toUpperCase() });
    assert.deepEqual(rebuilt, { ...saved, assets: [{ faucetId, amount }] });
    assert.deepEqual(await second.getPrivateSendReceipt({ operation: minimal, file: rebuilt! }), expected);
    assert.equal(await second.getPrivateNoteFile({ ...payment, noteId }), null);
    activeRead.mock.mockImplementationOnce(async () => ({ ...canonical, status: { status: 'candidate' as const, timestamp: now } }));
    assert.equal(await second.getPrivateNoteFile(payment), null);
    activeRead.mock.mockImplementationOnce(async () => {
      throw new GuardianHttpError(404, 'Not found', JSON.stringify({ code: 'delta_not_found', message: 'No delta', meta: { retryable: false } }));
    });
    assert.equal(await second.getPrivateNoteFile(payment), null);
    activeRead.mock.mockImplementationOnce(async () => ({ ...canonical, nonce: canonical.nonce + 1 }));
    await assert.rejects(second.getPrivateNoteFile(payment), /different account or nonce/i);
    const reads = activeRead.mock.callCount(), stopped = new AbortController();
    for (const wrong of [{ nonce: 0 }, { nonce: 1.5 }, { nonce: '1' as never }, { noteId: '0x12' }, { noteId: undefined as never }]) {
      await assert.rejects(second.getPrivateNoteFile({ ...payment, ...wrong }), /nonce and note ID/i);
    }
    const queued = second.getPrivateNoteFile({ ...payment, signal: stopped.signal });
    stopped.abort();
    await assert.rejects(queued, { name: 'AbortError' });
    await assert.rejects(second.getPrivateNoteFile({ ...payment, signal: stopped.signal }), { name: 'AbortError' });
    await second.getHistory();
    assert.equal(activeRead.mock.callCount(), reads);
  });

  await t.test('a device without the saved file delivers the confirmed note to its recipient', async t => {
    const payment = { nonce: minimal.nonce, noteId: file.noteId };
    const lookups = t.mock.method(rpc, 'getNotesById', async (ids: NoteId[]) => {
      assert.deepEqual(ids.map(id => id.toString()), [file.noteId]);
      return [new FetchedNote(created.id(), metadata, output.inclusionProof()!)];
    });
    const relay = t.mock.method(next.notes, 'sendPrivate');
    const before = headers.mock.callCount();

    activeRead.mock.mockImplementationOnce(async () => ({ ...canonical, status: { status: 'candidate' as const, timestamp: now } }));
    assert.equal(await second.deliverPrivateNote(payment), false);
    assert.equal(lookups.mock.callCount(), 0, 'the node learns nothing before Guardian confirms the payment');
    lookups.mock.mockImplementationOnce(async () => []);
    assert.equal(await second.deliverPrivateNote(payment), false);
    const stopped = new AbortController();
    lookups.mock.mockImplementationOnce(async () => {
      stopped.abort();
      return [new FetchedNote(created.id(), metadata, output.inclusionProof()!)];
    });
    await assert.rejects(second.deliverPrivateNote({ ...payment, signal: stopped.signal }), { name: 'AbortError' });
    lookups.mock.mockImplementationOnce(async () => [new FetchedNote(other.id(), metadata, output.inclusionProof()!)]);
    await assert.rejects(second.deliverPrivateNote(payment), /does not match/i);
    for (const extra of [new FetchedNote(created.id(), metadata, output.inclusionProof()!), new FetchedNote(other.id(), metadata, otherProof)]) {
      lookups.mock.mockImplementationOnce(async () => [new FetchedNote(created.id(), metadata, output.inclusionProof()!), extra]);
      await assert.rejects(second.deliverPrivateNote(payment), /multiple notes/i);
    }
    await assert.rejects(second.deliverPrivateNote({ ...payment, nonce: 0 }), /nonce and note ID/i);
    assert.equal(headers.mock.callCount(), before);
    for (const proof of [otherProof, NoteInclusionProof.mockAtBlock(includedBlock)]) {
      lookups.mock.mockImplementationOnce(async () => [new FetchedNote(created.id(), metadata, proof)]);
      await assert.rejects(second.deliverPrivateNote(payment), /inclusion proof/i);
      assert.equal(headers.mock.calls.at(-1)!.arguments[0], proof.location().blockNum());
    }
    const canceled = new AbortController();
    headers.mock.mockImplementationOnce(async () => {
      canceled.abort();
      return blockHeader;
    });
    await assert.rejects(second.deliverPrivateNote({ ...payment, signal: canceled.signal }), { name: 'AbortError' });
    await second.getHistory();
    assert.equal(relay.mock.callCount(), 0);

    relay.mock.mockImplementationOnce(async () => { throw new Error('Relay unavailable'); });
    await assert.rejects(second.deliverPrivateNote(payment), /Relay unavailable/);
    for (let copy = 0; copy < 2; copy++) assert.equal(await second.deliverPrivateNote(payment), true);
    assert.equal(relay.mock.calls.at(-1)!.arguments[0].to, maker.id().toString());

    // The recipient's own wallet finds the note in a normal sync, without Gotty or a file.
    const recipient = await MidenClient.createMock({ serializedMockChain: mined, serializedNoteTransport: await next.serializeMockNoteTransportNode() });
    t.after(() => recipient[Symbol.asyncDispose]());
    await recipient.syncChain();
    await recipient.accounts.import({ file: await chain.accounts.export(maker.id()) });
    await recipient.sync();
    assert.deepEqual(await listFungibleNotes(recipient, maker.id().toString()),
      [{ id: file.noteId, sender: accountId, faucetId: file.faucetId, amount: file.amount, visibility: 'private' }]);
  });

  await t.test('a device without the saved file sees when the recipient has claimed the note', async t => {
    const payment = { nonce: minimal.nonce, noteId: file.noteId };
    const claims = t.mock.method(rpc, 'getNullifierCommitHeight', async (nullifier: Word, from: number): Promise<number | undefined> => {
      assert.deepEqual([nullifier.toHex(), from], [created.nullifier().toHex(), 0]);
      return undefined;
    });

    activeRead.mock.mockImplementationOnce(async () => ({ ...canonical, status: { status: 'candidate' as const, timestamp: now } }));
    assert.equal(await second.isPrivateNoteClaimed(payment), false);
    assert.equal(claims.mock.callCount(), 0, 'the node learns nothing before Guardian confirms the payment');
    assert.equal(await second.isPrivateNoteClaimed(payment), false);
    claims.mock.mockImplementationOnce(async () => includedBlock + 1);
    await assert.rejects(second.isPrivateNoteClaimed(payment), /invalid.*consumption block/i);
    claims.mock.mockImplementationOnce(async () => includedBlock);
    assert.equal(await second.isPrivateNoteClaimed(payment), true);
    assert.equal(claims.mock.callCount(), 3);

    claims.mock.mockImplementationOnce(async () => { throw new Error('Node unavailable'); });
    await assert.rejects(second.isPrivateNoteClaimed(payment), /Node unavailable/);
    const stopped = new AbortController();
    claims.mock.mockImplementationOnce(async () => {
      stopped.abort();
      return includedBlock + 1;
    });
    await assert.rejects(second.isPrivateNoteClaimed({ ...payment, signal: stopped.signal }), { name: 'AbortError' });
    await assert.rejects(second.isPrivateNoteClaimed({ ...payment, nonce: 0 }), /nonce and note ID/i);
  });

  const searches = scans.mock.callCount(), canceled = new AbortController();
  activeRead.mock.mockImplementationOnce(async () => {
    canceled.abort();
    return canonical;
  });
  await assert.rejects(second.getPrivateSendReceipt({ file, operation: minimal, signal: canceled.signal }), { name: 'AbortError' });
  await second.getHistory();
  assert.equal(scans.mock.callCount(), searches);
  assert.equal(sign.mock.callCount(), 1);
  assert.equal(await next.notes.get(file.noteId), null);

  await t.test('a historical receipt includes its last eligible block and pages an open-ended approval through cancellation', async t => {
    const from = minimal.scanFrom, farTip = from + 100_000;
    t.mock.method(blockHeader, 'blockNum', () => farTip);
    const row = (id: string, block: number) => ({ id: () => TransactionId.fromHex(id), accountId: () => taker.id(), blockNum: () => block });
    const end = minimal.approvalExpiresAt!;
    scans.mock.mockImplementationOnce(async (start, stop) => {
      assert.deepEqual([start, stop], [from, end]);
      return [row(enriched.txId!, end)];
    });
    // Even a minimal saved handle that omitted the expiry is bounded by the signed summary.
    assert.deepEqual(await lookup(file, { ...minimal, approvalExpiresAt: undefined }), { ...expected, block: end });

    const { request } = await buildP2idTransactionRequest(next, accountId, maker.id().toString(), file.faucetId, file.amount,
      { noteType: NoteType.Private, boundBlockNum: from });
    const summary = await executeForSummaryAtTip(next, accountId, request);
    const [note] = request.expectedOutputOwnNotes();
    const noteId = note.id().toString();
    const legacy = { ...minimal, proposalId: summary.toCommitment().toHex(), approvalExpiresAt: undefined };
    const backup = { ...file, proposalId: legacy.proposalId, noteId, bytes: Uint8Array.from(
      NoteFile.fromExpectedNote(new NoteDetails(note.assets(), note.recipient()), note.metadata().tag(), from).serialize()) };
    const original = { ...canonical, deltaPayload: { ...canonical.deltaPayload,
      txSummary: { data: Buffer.from(summary.serialize()).toString('base64') } } };
    activeRead.mock.mockImplementation(async () => original);
    const legacyTx = transactionIdFromDelta(legacy.nonce, original.prevCommitment, original.newCommitment, summary);
    const stop = new AbortController();
    const windows: number[][] = [];
    const foundAt = from + 256;
    scans.mock.mockImplementation(async (start, end) => {
      windows.push([start, end]);
      if (windows.length === 2) stop.abort();
      return start <= foundAt && foundAt <= end ? [row(legacyTx, foundAt)] : [];
    });
    await assert.rejects(second.getPrivateSendReceipt({ operation: legacy, file: backup, signal: stop.signal }), { name: 'AbortError' });
    await second.getHistory();
    assert.deepEqual(windows, [[from, from + 127], [from + 128, from + 255]]);
    const retried = await second.getPrivateSendReceipt({ operation: legacy, file: backup });
    assert.deepEqual(retried, { txId: legacyTx, block: foundAt, noteId });
    assert.deepEqual(windows.slice(2), [[from, from + 127], [from + 128, from + 255], [from + 256, from + 383]]);
    assert.equal(sign.mock.callCount(), 1);
  });
});
