import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bytesToHex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import {
  Felt, FeltArray, MidenClient, Note, NoteAttachment, NoteMetadata, NoteRecipient, NoteScript, NoteStorage,
  NoteType, RpcClient, TransactionSummary,
} from '@miden-sdk/miden-sdk';
import { EcdsaSigner } from '@openzeppelin/miden-multisig-client';
import type { ExecutionDelta } from '@openzeppelin/guardian-client';
import { fromTypedDataSigner } from '@gotty/miden';
import { MidenPilotWallet } from '@gotty/miden/miden';
import { openPayments } from '../guides/first-payment.ts';
import { transactionIdFromDelta } from '../src/miden/transactions/id.ts';
import type { OperationHandle } from '../src/miden/operation-recovery/types.ts';
import { captureReports } from './helpers/notification-reports.ts';
import { createGuardianFixture } from './helpers/guardian-fixture.ts';
import { useLocalProver } from './helpers/native-execution.ts';

test('first-payment checkpoints and public outputs survive UI errors and reloads', async t => {
  const {
    accountFile, accountId, advance, chain, drafts, guardian, guardianApi, maker, network, now, offeredToken,
    openDevice, owner, pay, request, requestedToken, session, taker,
  } = await createGuardianFixture(t);

  await t.test('already canceled actions leave active, queued and subsequent reads alone', async t => {
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const history = t.mock.method(guardianApi, 'getDeltaHistory', async () => {
      await blocked;
      return { entries: [] };
    });
    const reason = new Error('The view was already closed');
    const canceled = AbortSignal.abort(reason);
    const id = '0x' + 'ab'.repeat(32);
    const active = session.getHistory();
    const queued = session.getHistory();
    const stopped = Promise.all([
      session.authorize(id, canceled),
      session.resumeSignedApproval(id, canceled),
      session.retryProof(canceled),
      session.retrySubmission(id, canceled),
    ].map(call => assert.rejects(call, error => error === reason)));
    const reads = Promise.allSettled([active, queued, session.getHistory()]);
    try {
      const outcome = await Promise.race([stopped.then(() => 'canceled'), new Promise(resolve => setImmediate(resolve))]);
      assert.equal(outcome, 'canceled', 'Canceled actions must not wait for the active read.');
      assert.equal(history.mock.callCount(), 1);
    } finally { release(); }
    assert.deepEqual((await reads).map(read => read.status), ['fulfilled', 'fulfilled', 'fulfilled']);
    assert.equal(history.mock.callCount(), 3);
  });

  await t.test('decimal and base-unit send overloads review the same terms without signing', async t => {
    const payer = await openDevice(chain, accountFile);
    t.mock.method(MidenClient, 'create', async () => payer);
    t.mock.method(payer, 'feeFaucetId', async () => requestedToken.id());
    const signer = new EcdsaSigner(owner);
    const signature = t.mock.method(signer, 'signCommitment');
    const wallet = await MidenPilotWallet.open(network, signer, () => {});
    t.after(() => wallet.close());
    const to = maker.id().toString();
    const decimal = await wallet.prepareSend(to, '0.000005');
    wallet.cancelReview(decimal.id);
    const units = await wallet.prepareSend({ to, amount: 5n });
    wallet.cancelReview(units.id);
    assert.ok(decimal.kind === 'send' && units.kind === 'send');
    assert.equal(decimal.recipient, units.recipient);
    assert.equal(decimal.amount, 5n);
    assert.equal(decimal.amount, units.amount);
    assert.equal(decimal.faucetId, pay.faucetId);
    assert.equal(units.faucetId, pay.faucetId);
    assert.equal(decimal.visibility, 'public');
    assert.equal(units.visibility, 'public');
    assert.equal(signature.mock.callCount(), 0);
  });

  await t.test('a checkpoint that awaits the same session fails promptly before signing', async t => {
    const payer = await openDevice(chain, accountFile);
    t.mock.method(MidenClient, 'create', async () => payer);
    const signer = new EcdsaSigner(owner);
    const signature = t.mock.method(signer, 'signCommitment');
    const lookup = t.mock.method(guardianApi, 'getDelta', async () => assert.fail('Reentrant read reached Guardian'));
    const config = { ...network, tokenId: session.tokenId };
    const wallet = await MidenPilotWallet.open(config, signer, () => {}, undefined, {
      async onOperationUpdate(handle) {
        await Promise.resolve();
        await wallet.getOperationStatus(handle);
      },
    });
    t.after(() => wallet.close());
    const review = await wallet.prepareSend({ to: maker.id().toString(), amount: 5n, faucetId: pay.faucetId, reusePendingProposal: false });
    const result = wallet.authorize(review.id);
    await assert.rejects(Promise.race([result, new Promise(resolve => setImmediate(resolve))]), { code: 'account_busy' });
    assert.equal(signature.mock.callCount(), 0);
    assert.equal(lookup.mock.callCount(), 0);
    wallet.cancelReview(review.id);
    t.mock.method(guardianApi, 'getDeltaHistory', async () => ({ entries: [] }));
    await wallet.getHistory();
  });

  await t.test('an abort listener closing a pending checkpoint shares the original shutdown', async t => {
    const payer = await openDevice(chain, accountFile);
    t.mock.method(MidenClient, 'create', async () => payer);
    const signer = new EcdsaSigner(owner);
    const signature = t.mock.method(signer, 'signCommitment');
    let entered!: () => void, nested: Promise<void> | undefined;
    const saving = new Promise<void>(resolve => { entered = resolve; });
    const reports = captureReports(t);
    const failure = new Error('View already unmounted');
    const onClose = t.mock.fn(() => { throw failure; });
    const wallet = await MidenPilotWallet.open({ ...network, tokenId: session.tokenId }, signer, () => {}, undefined, {
      onClose,
      onOperationUpdate(_handle, signal) {
        signal.addEventListener('abort', () => { nested = wallet.close(); }, { once: true });
        entered();
        return new Promise<void>(() => {});
      },
    });
    t.after(() => wallet.close());
    const review = await wallet.prepareSend({ to: maker.id().toString(), amount: 5n, faucetId: pay.faucetId, reusePendingProposal: false });
    const canceled = assert.rejects(wallet.authorize(review.id), { name: 'AbortError' });
    await saving;
    const closing = wallet.close();
    await Promise.all([closing, nested, canceled]);
    assert.equal(nested, closing);
    assert.equal(onClose.mock.callCount(), 1);
    assert.deepEqual(reports, [failure]);
    assert.equal(signature.mock.callCount(), 0);
  });

  await t.test('the first-payment guide recovers the exact receipt and public output after the recipient spends it', async t => {
    const payerDevice = await openDevice(chain, accountFile);
    const create = t.mock.method(MidenClient, 'create', async () => payerDevice);
    // Route the unmodified guide to the in-memory chain and its minted test token.
    const open = MidenPilotWallet.open;
    t.mock.method(MidenPilotWallet, 'open', (...args: Parameters<typeof open>) => {
      args[0] = network;
      return open(...args);
    });
    t.mock.method(payerDevice, 'feeFaucetId', async () => requestedToken.id());
    t.mock.method(globalThis, 'fetch', () => assert.fail('The example must stay on the test chain'));
    const tab = new Map<string, string>();
    const checkpoints: OperationHandle[] = [];
    const originalStore = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
    Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: {
      getItem: (key: string) => tab.get(key) ?? null,
      setItem(key: string, value: string) {
        tab.set(key, value);
        checkpoints.push(JSON.parse(value));
      },
    } });
    t.after(() => {
      if (originalStore) Object.defineProperty(globalThis, 'sessionStorage', originalStore);
      else Reflect.deleteProperty(globalThis, 'sessionStorage');
    });
    const signer = privateKeyToAccount(bytesToHex(owner.serialize().subarray(1)));
    let spendingSignatures = 0;
    const wallet = fromTypedDataSigner({ address: signer.address, signTypedData(data) {
      if (data.primaryType === 'MidenTransaction') {
        assert.equal(checkpoints.length, 1);
        spendingSignatures++;
      }
      return signer.signTypedData(data);
    } });
    const payments = await openPayments(wallet, new AbortController().signal);
    const first = payments.session;
    t.after(() => first.close());
    const recipient = (await payerDevice.accounts.create()).id();
    const sale = { recipientId: recipient.toString(), faucetId: pay.faucetId, amount: 5n };
    const review = await payments.prepare(sale.recipientId, '0.000005');
    assert.equal(review.amount, sale.amount);
    assert.equal(review.faucetId, sale.faucetId);
    await assert.rejects(payments.check(review.id), /No checkpoint/);
    const reference = (await payerDevice.transactions.captureAnchor(request)).blockHeader();
    const ack = new EcdsaSigner(guardian);
    t.mock.method(guardianApi, 'pushDelta', async (delta: ExecutionDelta) => ({ accountId, nonce: delta.nonce,
      ackScheme: 'ecdsa', ackPubkey: ack.publicKey, ackSig: await ack.signCommitment(review.id) }));
    useLocalProver(t, payerDevice);
    // A rendering error after apply must never make the caller think the payment failed.
    const stages: string[] = [];
    const renderingError = new Error('Progress view unmounted');
    const reports = captureReports(t);
    await first.authorize(review.id, undefined, stage => {
      stages.push(stage);
      if (stage === 'confirming') throw renderingError;
    });
    assert.deepEqual(stages, ['signing', 'proving', 'submitting', 'confirming']);
    assert.deepEqual(reports, [renderingError]);
    await advance(payerDevice);
    assert.equal(tab.size, 1);
    assert.equal(checkpoints.length, 2);
    const [minimal, operation] = checkpoints;
    assert.equal(minimal.txId, undefined);
    assert.equal(operation.proposalId, review.id);
    const txId = operation.txId!;
    const tx = (await payerDevice.transactions.list()).find(item => item.id().toHex() === txId)!;
    const [received] = await payerDevice.notes.listAvailable({ account: recipient });
    const note = received.toNote();
    const noteId = note.id().toString();
    const block = tx.transactionStatus().getBlockNum()!;
    assert.equal(received.inclusionProof()!.location().blockNum(), block);
    assert.equal(note.metadata().noteType(), NoteType.Public);
    await payerDevice.transactions.consume({ account: recipient, notes: [noteId] });
    await advance(payerDevice);
    assert.equal((await payerDevice.notes.get(noteId))?.isConsumed(), true);
    const tip = (await payerDevice.transactions.captureAnchor(request)).blockHeader();
    await first.close();

    const readerDevice = await openDevice(chain, accountFile);
    create.mock.mockImplementation(async () => readerDevice);
    t.mock.method(readerDevice, 'feeFaucetId', async () => requestedToken.id());
    const reopened = await openPayments(wallet, new AbortController().signal, first.id);
    const reader = reopened.session;
    assert.equal(reader.id, first.id);
    t.after(() => reader.close());
    const canonical = { ...drafts.get(review.id)!, newCommitment: tx.finalAccountState().toHex(), status: { status: 'canonical' as const, timestamp: now } };
    const deltas = t.mock.method(guardianApi, 'getDelta', async (id: string, nonce: number) => {
      assert.deepEqual([id, nonce], [operation.accountId, operation.nonce]);
      return canonical;
    });
    const rpc = RpcClient.prototype;
    t.mock.method(rpc, 'getBlockHeaderByNumber', async (height?: number) => height === reference.blockNum() ? reference : tip);
    const scans = t.mock.method(rpc, 'syncTransactions', async (from: number, to: number, accounts: Array<typeof recipient>) => {
      assert.deepEqual(accounts.map(value => value.toString()), [accountId]);
      assert.ok(from <= block && block <= to && to <= operation.txExpiresAt!);
      return [{ id: () => tx.id(), accountId: () => tx.accountId(), blockNum: () => block }];
    });
    t.mock.method(rpc, 'getNotesById', () => assert.fail('A public payment output needs no note-ID lookup'));
    t.mock.method(rpc, 'getNullifierCommitHeight', () => assert.fail('Reading the output must not track its recipient'));
    const original = { operation, txId, ...sale };
    const get = (change: Partial<typeof original> = {}) => reader.getPublicPaymentOutput({ ...original, ...change });
    assert.equal(await get({ operation: minimal }), null);
    assert.equal(await get({ txId: noteId }), null);
    assert.equal(deltas.mock.callCount(), 0);
    for (const change of [{ recipientId: accountId }, { faucetId: offeredToken.id().toString() }, { amount: sale.amount + 1n },
      { operation: { ...operation, proposalId: noteId } }]) assert.equal(await get(change), null);
    assert.equal(scans.mock.callCount(), 0);
    scans.mock.mockImplementationOnce(async () => []);
    assert.equal(await get(), null);
    await t.test('the signed reference block cannot contain the public payment itself', async () => {
      scans.mock.mockImplementationOnce(async () => [{ id: () => tx.id(), accountId: () => tx.accountId(), blockNum: () => operation.scanFrom }]);
      assert.equal(await get(), null);
    });
    // Two heights for the same transaction conflict. A canonical proposal still cannot tell us which block paid this invoice.
    scans.mock.mockImplementationOnce(async () => [operation.scanFrom, block].map(height =>
      ({ id: () => tx.id(), accountId: () => tx.accountId(), blockNum: () => height })));
    assert.deepEqual(await reader.getOperationStatus(operation), { status: 'confirmed', receipt: { proposalId: review.id } });
    const aborted = new AbortController();
    deltas.mock.mockImplementationOnce(async () => { aborted.abort(); return canonical; });
    await assert.rejects(reader.getPublicPaymentOutput({ ...original, signal: aborted.signal }), { name: 'AbortError' });
    const result = await get();
    assert.ok(result);
    assert.deepEqual([result.txId, result.block, result.noteId], [txId, block, noteId]);
    assert.deepEqual(result.bytes, Uint8Array.from(note.serialize()));
    assert.equal(Note.deserialize(result.bytes).id().toString(), noteId);

    // A fresh session can resolve a JSON checkpoint even after the recipient spends the note.
    await assert.rejects(reopened.check(noteId), /No checkpoint/);
    const included = await reopened.check(review.id);
    assert.deepEqual(included, { status: 'included', receipt: { proposalId: review.id, txId, block } });
    assert.equal(spendingSignatures, 1);

    await t.test('a version 1 checkpoint without an expiry cannot widen the signed interval', async t => {
      const { scanFrom, approvalExpiresAt } = operation;
      assert.ok(approvalExpiresAt && scanFrom > 0);
      const legacy = { ...operation, scanFrom: scanFrom - 1, approvalExpiresAt: undefined, txExpiresAt: approvalExpiresAt + 1 };
      assert.deepEqual(await reader.getOperationStatus(legacy), { status: 'confirmed', receipt: included.receipt });
      t.mock.method(tip, 'blockNum', () => legacy.txExpiresAt);
      for (const height of [scanFrom - 1, scanFrom, scanFrom + 1, approvalExpiresAt, approvalExpiresAt + 1]) {
        scans.mock.mockImplementationOnce(async () => [{ id: () => tx.id(), accountId: () => tx.accountId(), blockNum: () => height }]);
        const status = await reader.getOperationStatus(legacy);
        assert.equal(status.status, 'confirmed');
        const eligible: boolean = height > scanFrom && height <= approvalExpiresAt;
        assert.equal(status.receipt.block, eligible ? height : undefined);
        assert.equal(status.receipt.txId, eligible ? txId : undefined);
      }
    });

    const rawSummary = Buffer.from(canonical.deltaPayload.txSummary.data, 'base64');
    await t.test('a contradictory Guardian summary cannot settle the saved account or displace its proposal', async () => {
      // The first 15 bytes after the account version encode its ID.
      const foreign = Buffer.from(rawSummary);
      const offset = foreign.indexOf(taker.serialize().subarray(1, 16));
      assert.ok(offset > 0);
      foreign.set(maker.serialize().subarray(1, 16), offset);
      assert.equal(TransactionSummary.deserialize(foreign).accountDelta().id().toString(), maker.id().toString());
      for (const data of [foreign, Buffer.concat([rawSummary, Buffer.of(0)])]) {
        deltas.mock.mockImplementationOnce(async () => ({ ...canonical, deltaPayload: { ...canonical.deltaPayload,
          txSummary: { data: data.toString('base64') } } }));
        scans.mock.mockImplementationOnce(async () => []);
        assert.equal((await reader.getOperationStatus(operation)).status, 'unknown');
      }
    });

    // Protocol 0.19 serializes a Partial as metadata, recipient digest, assets and attachments.
    // Its public JS bindings can parse a Partial but do not expose a constructor. Change only this output's representation.
    const rawNote = Buffer.from(note.serialize());
    const at = rawSummary.indexOf(rawNote);
    const metadataEnd = 1 + 1 + 15 + 4; // version, note type, sender ID, tag
    const assetsEnd = rawNote.indexOf(note.script().serialize(), metadataEnd);
    assert.ok(at > 0 && assetsEnd > metadataEnd);
    assert.equal(rawSummary[at - 1], 0); // Full
    assert.equal(rawNote.at(-1), 0); // no attachments
    function alternateSummary(output: Buffer) {
      const bytes = Buffer.concat([rawSummary.subarray(0, at - 1), output, rawSummary.subarray(at + rawNote.length)]);
      return TransactionSummary.deserialize(bytes);
    }
    function serve(summary: TransactionSummary) {
      deltas.mock.mockImplementationOnce(async () => ({ ...canonical, deltaPayload: { ...canonical.deltaPayload,
        txSummary: { data: Buffer.from(summary.serialize()).toString('base64') } } }));
    }
    const reduced = alternateSummary(Buffer.concat([Buffer.of(1), rawNote.subarray(0, metadataEnd),
      note.recipient().digest().serialize(), rawNote.subarray(metadataEnd, assetsEnd), Buffer.of(0)]));
    assert.equal(reduced.toCommitment().toHex(), operation.proposalId);
    assert.equal(reduced.outputNotes().notes().find(output => output.id().toString() === noteId)!.intoFull(), undefined);
    serve(reduced);
    assert.deepEqual(await get(), result);

    // Bind the handle to each changed summary too. A more permissive reader would reach the RPC for these unrelated outputs.
    const priorScans = scans.mock.callCount();
    async function rejectChange(changed: TransactionSummary) {
      const changedId = transactionIdFromDelta(operation.nonce, canonical.prevCommitment, canonical.newCommitment, changed);
      const changedOperation = { ...operation, txId: changedId, proposalId: changed.toCommitment().toHex() };
      serve(changed);
      assert.equal(await get({ operation: changedOperation, txId: changedId }), null);
    }
    const attached = Note.withAttachments(note.assets(), note.metadata(), note.recipient(), [new NoteAttachment()]);
    for (const other of [
      attached,
      new Note(note.assets(), new NoteMetadata(taker.id(), NoteType.Private, note.metadata().tag()), note.recipient()),
      new Note(note.assets(), new NoteMetadata(recipient, NoteType.Public, note.metadata().tag()), note.recipient()),
      new Note(note.assets(), note.metadata(), new NoteRecipient(note.recipient().serialNum(), NoteScript.p2id(),
        new NoteStorage(new FeltArray([recipient.suffix(), recipient.prefix(), new Felt(0n), new Felt(1n)])))),
    ]) await rejectChange(alternateSummary(Buffer.concat([Buffer.of(0), other.serialize()])));

    // MockChain charges zero here. Add a second real output alongside the valid payment in its u16-length output list.
    const countOffset = at - 1 - 2;
    assert.equal(rawSummary.readUInt16LE(countOffset), 1);
    const extra = Buffer.concat([rawSummary.subarray(0, countOffset), Buffer.of(2, 0), rawSummary.subarray(countOffset + 2, at + rawNote.length),
      Buffer.of(0), attached.serialize(), rawSummary.subarray(at + rawNote.length)]);
    await rejectChange(TransactionSummary.deserialize(extra));
    assert.equal(scans.mock.callCount(), priorScans);
    assert.equal(spendingSignatures, 1);
    assert.equal(await readerDevice.notes.get(noteId), null);

    // The host closed before it could record the receipt. Only the pre-broadcast checkpoint survived.
    await reader.close();
    const recoveredDevice = await openDevice(chain, accountFile);
    create.mock.mockImplementation(async () => recoveredDevice);
    t.mock.method(recoveredDevice, 'feeFaucetId', async () => requestedToken.id());
    const recovered = await openPayments(wallet, new AbortController().signal, first.id);
    t.after(() => recovered.session.close());
    assert.deepEqual(await recovered.check(review.id), included);
    assert.equal(tab.size, 1);
    assert.equal(checkpoints.length, 2);
    assert.equal(spendingSignatures, 1);
  });
});
