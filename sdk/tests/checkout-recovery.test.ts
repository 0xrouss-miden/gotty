import assert from 'node:assert/strict';
import { test } from 'node:test';
import { IDBFactory } from 'fake-indexeddb';
import * as packaged from '@gotty/miden/dapp';
import * as source from '../src/dapp.ts';
import {
  AccountId, Felt, FeltArray, FungibleAsset, Note, NoteAssets, NoteFile, NoteMetadata, NoteRecipient, NoteScript, NoteStorage,
  NoteTag, NoteType, OutputNote,
} from '@miden-sdk/miden-sdk';
import { checkoutOrders } from '../src/dapp/checkout.ts';
import { privateDelivery, privateSendFingerprint } from '../src/dapp/delivery.ts';
import { privatePaymentDigest } from '../src/dapp/delivery-digest.ts';
import { UnavailableReservation, type PaymentJournal, type SavedPayment } from '../src/dapp/journal.ts';
import { createOrders } from '../src/dapp/orders.ts';
import { copyPrivatePayment, copyPublicPayment, paymentFingerprint } from '../src/dapp/payment.ts';
import type { OperationHandle, OperationUpdate, SavePrivateNoteFile, SendOptions } from '../src/index.ts';
import { ApprovalPublicationError, PrivateClaimUnavailableError } from '../src/miden/errors.ts';
import { entryContracts } from './helpers/entry-contracts.ts';
import { deferred, hostFrame } from './helpers/payment-frame.ts';
import { createGuardianFixture } from './helpers/guardian-fixture.ts';

const origin = 'https://merchant.example';
const signal = new AbortController().signal;
const accountId = '0x9aa0b2fbbbf70d416310f9553d4772';
const recipientId = '0x1f54dec1b1066fc120cf25e9d6731a';
const faucetId = '0x05374baea7087bd11e1e860eb0b698';
const key = { network: 'testnet', origin, accountId, requestId: 'original' } as const;
const proposal = { version: 1, network: 'testnet', accountId, guardianCommitment: '0x' + '11'.repeat(32),
  proposalId: '0x' + '22'.repeat(32), nonce: 1, scanFrom: 10, approvalExpiresAt: 16 } as const;
const transaction = { ...proposal, txId: '0x' + '33'.repeat(32), txExpiresAt: 20 };
const review = { id: proposal.proposalId, operation: proposal, kind: 'send', visibility: 'public', amount: 1n,
  recipient: recipientId, faucetId, fee: 0n, feeFaucetId: faucetId, expiresAt: undefined } as const;
const unexpected = async () => assert.fail('This status read must never authorize, reserve, deliver or sign.');
const journal: PaymentJournal = { get: async () => undefined, decide: unexpected, onOperationUpdate: unexpected };
const delivery = { reviewing: () => false, observedPayment: () => false, checkOrder() {}, existing: unexpected, file: unexpected, acknowledge: unexpected };
const context = { origin, check: () => {}, sessionLifetime: signal, signal, delivery };

function payment(senderAddress: string, recipientAddress: string, issuer: string, noteType = 'public') {
  return { type: 'send', payload: { senderAddress, recipientAddress, faucetId: issuer, noteType, amount: 1 } };
}

test('revoking a checkout interrupts preparation before it can request approval', async t => {
  const { session, maker, pay, approvals } = await createGuardianFixture(t);
  const grant = new AbortController();
  t.mock.method(session, 'prepareSend', async ({ signal }: { signal: AbortSignal }) => {
    assert.equal(signal, grant.signal);
    grant.abort();
    signal.throwIfAborted();
  });
  const host = checkoutOrders({ session, journal, reviewRequest: () => true, confirmPayment: unexpected },
    origin, grant.signal, () => grant.signal.throwIfAborted());
  await assert.rejects(host.requestPayment('order', payment(session.id, maker.id().toString(), pay.faucetId)), { name: 'AbortError' });
  assert.equal(approvals.mock.callCount(), 0);
});

test('a checkout cannot replace a wallet review and reports the conflict only to the host', async t => {
  const { session, maker, pay, approvals } = await createGuardianFixture(t);
  const to = maker.id().toString();
  const original = await session.prepareSend({ to, amount: 5n, faucetId: pay.faucetId });
  const onPreparationError = t.mock.fn();
  const host = checkoutOrders({ session, journal, reviewRequest: () => true, confirmPayment: unexpected, onPreparationError },
    origin, signal, () => {});
  await assert.rejects(host.requestPayment('order', payment(session.id, to, pay.faucetId)), { code: 'account_busy' });
  assert.equal(onPreparationError.mock.callCount(), 1);
  // A displaced review would fail lookup before reaching the caller's cancellation check.
  await assert.rejects(session.authorize(original.id, AbortSignal.abort()), { name: 'AbortError' });
  assert.equal(approvals.mock.callCount(), 0);
});

test('standard BasicWallet recipient routes are accepted in both payment envelopes', () => {
  const recipient = 'mtst1aq04fhkpkyrxlsfqeuj7n4nnrg7fhlmu_qr7qqq9wr6w';
  assert.ok(copyPublicPayment(payment(accountId, recipient, faucetId)));
  assert.ok(copyPrivatePayment(payment(accountId, recipient, faucetId, 'private')));
  assert.equal(copyPublicPayment(payment(accountId, recipient + 'x', faucetId)), undefined);
});

test('a receipt past the approval window cannot become an included order', async () => {
  const receipt = { proposalId: proposal.proposalId, txId: transaction.txId, block: 19 };
  const session = { id: accountId, authorize: unexpected, getOperationStatus: async () => ({ status: 'confirmed', receipt } as const) };
  const orders = createOrders({ ...context, session, send: undefined,
    journal: { ...journal, get: async () => ({ fingerprint: 'a'.repeat(64), operation: transaction }) } });
  assert.deepEqual(await orders.getStatus(key.requestId, []), { status: 'confirmed' });
  receipt.block = 16;
  assert.deepEqual(await orders.getStatus(key.requestId, []), { status: 'included', txId: transaction.txId, block: 16 });
});

test('a checkout status or replay cannot return a receipt after the journal loses or changes the reservation', async () => {
  const fingerprint = 'a'.repeat(64);
  const receipt = { proposalId: proposal.proposalId, txId: transaction.txId, block: 14 };
  for (const change of ['remove', 'deny', 'terms', 'proposal', 'execution', 'expiry', 'rollback'] as const) {
    let row: SavedPayment | undefined;
    const session = { id: accountId, authorize: unexpected, getOperationStatus: async () => {
      // Some application journals return a shared object instead of IndexedDB's structured clone.
      switch (change) {
        case 'remove': row = undefined; break;
        case 'deny': row = { fingerprint, denied: true }; break;
        case 'terms': Object.assign(row!, { fingerprint: 'b'.repeat(64) }); break;
        case 'proposal': Object.assign(row!.operation!, { nonce: 2 }); break;
        case 'execution': Object.assign(row!.operation!, { txId: proposal.proposalId }); break;
        case 'expiry': Object.assign(row!.operation!, { txExpiresAt: 19 }); break;
        case 'rollback': row = { fingerprint, operation: proposal }; break;
      }
      return { status: 'confirmed', receipt } as const;
    } };
    const orders = createOrders({ ...context, session, send: undefined, journal: { ...journal, get: async () => row } });
    for (const read of [() => orders.getStatus(key.requestId, []), () => orders.place({ key, fingerprint }, unexpected)]) {
      row = { fingerprint, operation: { ...transaction } };
      await assert.rejects(read(), { code: 'unavailable' }, change);
    }
  }
});

test('a transaction recorded during reconciliation supersedes a stale proposal-only result', async () => {
  const fingerprint = 'privateSwapFill:' + 'a'.repeat(64);
  const receipt = { proposalId: proposal.proposalId, txId: transaction.txId, block: 14 };
  const queried: OperationHandle[] = [];
  let saved: OperationHandle = proposal;
  const session = { id: accountId, authorize: unexpected, getOperationStatus: async (operation: OperationHandle) => {
    queried.push(operation);
    saved = transaction;
    return operation.txId ? { status: 'confirmed', receipt } as const : { status: 'expired' } as const;
  } };
  const orders = createOrders({ ...context, session, send: undefined,
    journal: { ...journal, get: async () => ({ fingerprint, operation: saved }) } });
  assert.deepEqual(await orders.getStatus(key.requestId, ['privateP2idClaim']), { status: 'unknown' });
  assert.deepEqual(queried, []);
  assert.deepEqual(await orders.getStatus(key.requestId, ['privateSwapFill']), { status: 'included', txId: transaction.txId, block: 14 });
  assert.deepEqual(queried, [proposal, transaction]);
});

test('only identical requests share a pending claim and only a claim grant can see its lost reservation', async () => {
  const fingerprint = 'privateP2idClaim:' + 'a'.repeat(64);
  const order = { key, fingerprint };
  const result = deferred<{ status: 'pending' }>();
  const session = { id: accountId, authorize: unexpected, getOperationStatus: unexpected };
  const missing = new UnavailableReservation(fingerprint);
  let lost = false;
  const orders = createOrders({ ...context, session, send: undefined,
    journal: { ...journal, get: async () => { if (lost) throw missing; return undefined; } } });
  const pending = orders.place(order, () => result.promise);
  assert.equal(orders.place(order, unexpected), pending);
  assert.throws(() => orders.place({ key, fingerprint: 'other' }, unexpected), { code: 'conflict' });
  assert.throws(() => orders.place({ key: { ...key, requestId: 'other' }, fingerprint }, unexpected), { code: 'busy' });
  assert.throws(() => orders.getPrivatePaymentFile(key.requestId), { code: 'busy' });
  assert.deepEqual(await orders.getStatus(key.requestId, ['privateSwapFill']), { status: 'unknown' });
  assert.deepEqual(await orders.getStatus(key.requestId, ['privateP2idClaim']), { status: 'pending' });
  result.resolve({ status: 'pending' });
  await pending;
  lost = true;
  assert.deepEqual(await orders.getStatus(key.requestId, []), { status: 'unknown' });
  await assert.rejects(orders.getStatus(key.requestId, ['privateP2idClaim']), error => error === missing);
});

test('a late transaction with an unresolved receipt prevents resuming a signed checkout or rejecting its claim', async t => {
  for (const claim of [false, true]) {
    let saved: SavedPayment | undefined;
    const store: PaymentJournal = { ...journal, get: async () => saved, decide: async (_, fingerprint) => {
      saved = { fingerprint, operation: proposal };
      return true;
    } };
    const authorize = t.mock.fn(async (_id: string, _signal?: AbortSignal, _progress?: unknown, verify?: OperationUpdate) => {
      await verify!(proposal, signal);
      if (claim) throw new PrivateClaimUnavailableError('consumed', proposal.proposalId);
      throw new ApprovalPublicationError(review.id, new Error('Lost reply'));
    });
    const resumeSignedApproval = t.mock.fn(unexpected);
    const getOperationStatus = t.mock.fn(async () => {
      saved = { fingerprint: saved!.fingerprint, operation: transaction };
      return { status: 'unknown' } as const;
    });
    const session = { id: accountId, address: accountId, signal, tokenId: faucetId, authorize, resumeSignedApproval,
      getOperationStatus, prepareSend: async () => review, cancelReview: () => {} };
    if (claim) {
      const orders = createOrders({ ...context, session, send: undefined, journal: store });
      const payout = { ...review, kind: 'claim', visibility: 'private', senderId: recipientId, recipientId: accountId,
        noteId: proposal.proposalId } as const;
      assert.deepEqual(await orders.approve({ key, fingerprint: 'privateP2idClaim:' + 'a'.repeat(64) }, payout, () => true), { status: 'unknown' });
    } else {
      const host = checkoutOrders({ session, journal: store, reviewRequest: () => true, confirmPayment: () => true, confirmApprovalRetry: () => true },
        origin, signal, () => {});
      assert.deepEqual(await host.requestPayment(key.requestId, payment(accountId, recipientId, faucetId)), { status: 'unknown' });
    }
    assert.equal(authorize.mock.callCount(), 1);
    assert.equal(getOperationStatus.mock.callCount(), 2);
    assert.equal(resumeSignedApproval.mock.callCount(), 0);
  }
});

test('checkout cannot switch to another proposal with identical terms after authorization or a signed retry', async t => {
  const fingerprint = 'a'.repeat(64);
  for (const retry of [false, true]) {
    let saved: OperationHandle = proposal;
    const replace = () => { saved = { ...transaction, proposalId: '0x' + '99'.repeat(32) }; };
    const authorize = t.mock.fn(async (): Promise<never> => {
      if (retry) throw new ApprovalPublicationError(review.id, new Error('Lost reply'));
      replace();
      throw new Error('Lost reply');
    });
    const resumeSignedApproval = t.mock.fn(async (): Promise<never> => { replace(); throw new Error('Lost reply'); });
    const session = { id: accountId, authorize, resumeSignedApproval, getOperationStatus: async (operation: OperationHandle) =>
      operation.txId ? { status: 'confirmed', receipt: { proposalId: operation.proposalId, txId: operation.txId, block: 14 } } as const
        : { status: 'unknown' } as const };
    const orders = createOrders({ ...context, session, send: undefined,
      journal: { ...journal, decide: async () => true, get: async () => ({ fingerprint, operation: saved }) } });
    await assert.rejects(orders.approve({ key, fingerprint }, review, () => true, () => true), { code: 'unavailable' });
    assert.equal(authorize.mock.callCount(), 1);
    assert.equal(resumeSignedApproval.mock.callCount(), Number(retry));
  }
});

test('checkout remembers the verified execution when approval or a signed retry settles', async t => {
  const fingerprint = 'a'.repeat(64);
  const receipt = { proposalId: proposal.proposalId, txId: transaction.txId, block: 14 };
  for (const retry of [false, true]) for (const interrupted of [false, true]) {
    for (const next of [proposal, { ...transaction, txExpiresAt: 19 }, { ...transaction, txId: proposal.proposalId }, transaction]) {
      let saved: OperationHandle = proposal;
      const store = { ...journal, decide: async () => true, get: async () => ({ fingerprint, operation: saved }) };
      const execute = t.mock.fn(async (_id: string, _signal?: AbortSignal, _progress?: unknown, verify?: OperationUpdate) => {
        saved = transaction;
        await verify!(transaction, signal);
        saved = next;
        if (interrupted) throw new Error('Lost reply');
      });
      const session = { id: accountId, authorize: retry ? async () => { throw new ApprovalPublicationError(review.id, new Error('Lost reply')); } : execute,
        resumeSignedApproval: retry ? execute : unexpected,
        getOperationStatus: async (operation: OperationHandle) => operation.txId
          ? { status: 'confirmed', receipt } as const : { status: 'unknown' } as const };
      const orders = createOrders({ ...context, session, send: undefined, journal: store });
      const result = orders.approve({ key, fingerprint }, review, () => true, () => true);
      if (next === transaction) assert.deepEqual(await result, { status: 'included', txId: transaction.txId, block: 14 });
      else await assert.rejects(result, { code: 'unavailable' });
      assert.equal(execute.mock.callCount(), 1);
    }
  }
});

test('a private order replay and a status lookup recover the same funded receipt without another review', async () => {
  const receipt = { proposalId: proposal.proposalId };
  const session = { id: accountId, authorize: unexpected, getOperationStatus: async () => ({ status: 'confirmed', receipt } as const) };
  const fingerprint = await privateSendFingerprint(key, recipientId, faucetId, 1n);
  const funded = { status: 'included', txId: transaction.txId, block: 14 } as const;
  const orders = createOrders({ ...context, session, send: { recipientId }, delivery: { ...delivery, existing: async () => funded },
    journal: { ...journal, get: async () => ({ fingerprint, operation: proposal }) } });
  assert.deepEqual(await orders.getStatus(key.requestId, []), { status: 'unknown' });
  assert.deepEqual(await orders.getStatus(key.requestId, ['privateP2idSend']), funded);
  assert.deepEqual(await orders.place({ key, fingerprint }, unexpected), funded);
});

function privateFile(amount = 1n) {
  const target = AccountId.fromHex(recipientId);
  const storage = new NoteStorage(new FeltArray([target.suffix(), target.prefix(), new Felt(0n), new Felt(0n)]));
  const note = new Note(new NoteAssets([new FungibleAsset(AccountId.fromHex(faucetId), amount)]),
    new NoteMetadata(AccountId.fromHex(accountId), NoteType.Private, NoteTag.withAccountTarget(target)),
    NoteRecipient.fromScript(NoteScript.p2id(), storage));
  const noteId = note.id().toString();
  const bytes = Uint8Array.from(NoteFile.fromOutputNote(OutputNote.full(note)).serialize());
  return { noteId, bytes, senderId: accountId, recipientId, proposalId: proposal.proposalId, faucetId, amount };
}

// Reload between the demo's source entry and the installed SDK. Only durable data crosses the boundary.
for (const [label, writer, reader] of [['source to package', source, packaged], ['package to source', packaged, source]] as const) {
  test(label + ' · a private checkout recovers a lost reply and requires fresh delivery consent before acknowledgement',
    { timeout: 5000 }, async t => {
      globalThis.indexedDB = new IDBFactory();
      const { ask, element } = hostFrame(t, origin, 'https://wallet.example');
      const file = privateFile();
      const { requestId } = key;
      const request = { method: 'requestPrivatePayment', requestId, transaction: payment(accountId, recipientId, faucetId, 'private') };
      const ack = { method: 'ackPrivatePaymentFile', requestId, noteId: file.noteId, digest: await privatePaymentDigest(file.bytes) };
      const included = { status: 'included', txId: transaction.txId, block: 14 };
      const connect = async () => {
        const reply = await ask({ method: 'connect', requiredFeatures: ['privateP2idSend'], expectedRecipientId: recipientId });
        assert.equal(reply.type, 'result');
      };
      const result = async (fields: object) => {
        const reply = await ask(fields);
        assert.equal(reply.type, 'result');
        return reply.result;
      };
      const journal = writer.createPaymentJournal(), outbox = writer.createPrivatePaymentOutbox();
      let save!: SavePrivateNoteFile;
      const prepareSend = async (input: SendOptions | string) => {
        assert.ok(typeof input === 'object' && input.visibility === 'private' && input.saveNoteFile);
        assert.ok(await input.confirmDisclosure({
          action: 'send', accountId, recipientId, faucetId, amount: 1n,
          guardian: { url: origin, receives: 'payment-details-and-salt' },
          prover: { url: origin, receives: 'transaction-witness' }, validators: { receives: 'transaction-inputs' },
          rpc: { url: origin, receives: 'sync-queries-and-proven-transaction', noteLookup: 'output-note-id' },
        }, signal));
        save = input.saveNoteFile;
        return { ...review, visibility: 'private', noteId: file.noteId } as const;
      };
      const verified: OperationHandle[] = [];
      const authorize = t.mock.fn(async (_id: string, _caller?: AbortSignal, _progress?: unknown, verify?: OperationUpdate) => {
        await save(file, signal);
        for (const handle of [proposal, transaction]) {
          await journal.onOperationUpdate(handle, signal);
          await verify!(handle, signal);
          verified.push(handle);
        }
        throw new Error('Lost broadcast reply');
      });
      const session = { id: accountId, address: accountId, tokenId: faucetId, signal, cancelReview() {},
        prepareSend, authorize, getOperationStatus: async () => ({ status: 'unknown' } as const), getPrivateSendReceipt: async () => null };
      const frame = { frame: element, expectedOrigin: origin, signal, reviewRequest: unexpected, confirmPayment: unexpected };
      const close = writer.attachPaymentFrame({ ...frame, session, journal, privateP2idSend: {
        recipientId, outbox, confirmDisclosure: () => true, confirmPayment: () => true, confirmDelivery: unexpected,
      } });
      await connect();
      assert.deepEqual(await result(request), { status: 'unknown' });
      assert.deepEqual(verified, [proposal, transaction]);
      assert.deepEqual(await result({ method: 'getPrivatePaymentFile', requestId }), { state: 'awaiting-funding' });
      close();
      const restored = reader.createPaymentJournal();
      assert.deepEqual((await restored.get(key))?.operation, transaction);
      const confirmDelivery = t.mock.fn(() => true);
      const stop = reader.attachPaymentFrame({ ...frame, journal: restored, session: {
        ...session, prepareSend: unexpected, authorize: unexpected,
        getOperationStatus: async () => ({ status: 'confirmed', receipt: { proposalId: proposal.proposalId } }),
        getPrivateSendReceipt: async () => ({ txId: transaction.txId, noteId: file.noteId, block: 14 }),
      }, privateP2idSend: { recipientId, outbox: reader.createPrivatePaymentOutbox(),
        confirmPayment: unexpected, confirmDisclosure: unexpected, confirmDelivery } });
      await connect();
      assert.deepEqual(await result(request), included);
      assert.deepEqual(await result({ method: 'getPaymentStatus', requestId }), included);
      assert.deepEqual(await result(ack), { state: 'unavailable' });
      assert.deepEqual(await result({ method: 'getPrivatePaymentFile', requestId }),
        { state: 'ready', noteId: file.noteId, noteBytes: Buffer.from(file.bytes).toString('base64') });
      assert.deepEqual(await result({ ...ack, digest: '0'.repeat(64) }), { state: 'unavailable' });
      assert.equal((await outbox.get(key))?.acknowledged, undefined);
      assert.deepEqual(await result(ack), { state: 'acknowledged' });
      assert.equal((await outbox.get(key))?.acknowledged, true);
      assert.equal(confirmDelivery.mock.callCount(), 1);
      assert.equal(authorize.mock.callCount(), 1);
      stop();
    });
}

test('a private fallback must keep the reconciled reservation even when no funding receipt is returned', async () => {
  const file = privateFile();
  const fingerprint = await privateSendFingerprint(key, recipientId, faucetId, file.amount);
  const replacement = { ...proposal, proposalId: '0x' + '99'.repeat(32) };
  for (const change of ['swap', 'forget', 'null receipt', 'no outbox'] as const) {
    let active: OperationHandle | undefined = proposal;
    const store = { ...journal, get: async () => active && { fingerprint, operation: active } };
    const outbox = { save: unexpected, acknowledge: unexpected, get: async () => {
      if (change === 'swap') active = replacement;
      if (change === 'forget' || change === 'no outbox') active = undefined;
      if (change === 'no outbox') return;
      const operation = active ?? proposal;
      return { key, fingerprint, operation, file: { ...file, proposalId: operation.proposalId } };
    } };
    const session = { id: accountId, signal, authorize: unexpected,
      getOperationStatus: async () => ({ status: 'confirmed', receipt: { proposalId: proposal.proposalId } } as const),
      getPrivateSendReceipt: async () => {
        if (change === 'null receipt') { active = undefined; return null; }
        return { noteId: file.noteId, block: 14, txId: transaction.txId };
      } };
    const delivery = privateDelivery({ recipientId, outbox, confirmDelivery: unexpected }, session, store, signal, () => {});
    const orders = createOrders({ ...context, session, send: { recipientId }, delivery, journal: store });
    await assert.rejects(orders.getStatus(key.requestId, ['privateP2idSend']), { code: 'unavailable' }, change);
    active = proposal;
    await assert.rejects(orders.place({ key, fingerprint }, unexpected), { code: 'unavailable' }, change);
  }
});

test('a private fallback keeps the transaction first observed during the receipt lookup until the last journal read', async () => {
  const file = privateFile();
  const fingerprint = await privateSendFingerprint(key, recipientId, faucetId, file.amount);
  const outbox = { save: unexpected, acknowledge: unexpected, get: async () => ({ key, fingerprint, operation: proposal, file }) };
  for (const funded of [true, false]) {
    for (const final of [proposal, { ...transaction, txExpiresAt: 19 }, transaction]) {
      // The first journal read after the receipt sees a new transaction. A later one must retain both fields.
      let queried = false, observed = false;
      const store = { ...journal, get: async () => {
        const operation = !queried ? proposal : observed ? final : transaction;
        if (queried) observed = true;
        return { fingerprint, operation };
      } };
      const session = { id: accountId, signal, authorize: unexpected,
        getOperationStatus: async () => ({ status: 'confirmed', receipt: { proposalId: proposal.proposalId } } as const),
        getPrivateSendReceipt: async () => {
          queried = true;
          return funded ? { noteId: file.noteId, block: 14, txId: transaction.txId } : null;
        } };
      const delivery = privateDelivery({ recipientId, outbox, confirmDelivery: unexpected }, session, store, signal, () => {});
      const orders = createOrders({ ...context, session, send: { recipientId }, delivery, journal: store });
      const result = orders.getStatus(key.requestId, ['privateP2idSend']);
      if (final === transaction) {
        assert.deepEqual(await result, funded ? { status: 'included', txId: transaction.txId, block: 14 } : { status: 'confirmed' });
      } else await assert.rejects(result, { code: 'unavailable' });
      assert.ok(observed);
    }
  }
});

test('private delivery retains the journal transaction through receipt, consent and acknowledgement', async t => {
  const file = privateFile();
  const fingerprint = await privateSendFingerprint(key, recipientId, faucetId, file.amount);
  const digest = await privatePaymentDigest(file.bytes);
  for (const stage of ['receipt', 'consent', 'ack'] as const) {
    for (const next of [undefined, proposal, { ...transaction, txExpiresAt: 19 }, transaction]) {
      let active: OperationHandle | undefined = next === transaction ? proposal : transaction;
      const store = { ...journal, get: async () => active && { fingerprint, operation: active } };
      const acknowledge = t.mock.fn(async () => {});
      const outbox = { save: unexpected, acknowledge, get: async () => ({ key, fingerprint, operation: proposal, file }) };
      const session = { id: accountId, signal, getPrivateSendReceipt: async () => {
        if (stage === 'receipt') active = next;
        return { noteId: file.noteId, block: 14, txId: transaction.txId };
      } };
      const grant = privateDelivery({ recipientId, outbox, confirmDelivery: () => {
        if (stage === 'consent') active = next;
        return true;
      } }, session, store, signal, () => {});
      if (stage === 'receipt' && next !== transaction) {
        await assert.rejects(grant.file(key), { code: 'unavailable' });
      } else if (stage === 'consent' && next !== transaction) {
        assert.deepEqual(await grant.file(key), { state: 'unavailable' });
      } else {
        assert.equal((await grant.file(key)).state, 'ready');
        if (stage === 'ack') active = next;
        assert.equal((await grant.acknowledge(key, file.noteId, digest)).state, next === transaction ? 'acknowledged' : 'unavailable');
        if (next === transaction) {
          active = proposal;
          assert.deepEqual(await grant.acknowledge(key, file.noteId, digest), { state: 'unavailable' });
        }
      }
      assert.equal(acknowledge.mock.callCount(), Number(next === transaction));
    }
  }
});

test('a shared outbox cannot switch the requested amount while the recipient grant is checked', async () => {
  const fingerprint = await privateSendFingerprint(key, recipientId, faucetId, 1n);
  const row = { key, fingerprint, operation: proposal, file: privateFile() };
  const other = { fingerprint: await privateSendFingerprint(key, recipientId, faucetId, 2n), file: privateFile(2n) };
  const outbox = { save: unexpected, acknowledge: unexpected, get: async () => {
    queueMicrotask(() => queueMicrotask(() => Object.assign(row, other)));
    return row;
  } };
  const session = { id: accountId, signal, getPrivateSendReceipt: async () => ({
    noteId: other.file.noteId, block: 14, txId: transaction.txId,
  }) };
  const grant = privateDelivery({ recipientId, outbox, confirmDelivery: unexpected }, session, journal, signal, () => {});
  await assert.rejects(grant.existing(key, fingerprint), { code: 'unavailable' });
});

test('a recovered private file needs exact funding and separate delivery consent in the new profile', async t => {
  const file = privateFile();
  const fingerprint = await privateSendFingerprint(key, recipientId, faucetId, file.amount);
  const outbox = { save: unexpected, acknowledge: unexpected, get: async () => ({ key, fingerprint, operation: transaction, file }) };
  const confirmDelivery = t.mock.fn(() => false);
  const proof = { noteId: file.noteId, block: 14, txId: transaction.txId };
  let receipt: typeof proof | null = null;
  const session = { id: accountId, signal, getPrivateSendReceipt: async () => receipt };
  const grant = privateDelivery({ recipientId, outbox, confirmDelivery }, session, journal, signal, () => {});
  assert.deepEqual(await grant.existing(key), { status: 'unknown' });
  assert.deepEqual(await grant.file(key), { state: 'awaiting-funding' });
  await assert.rejects(grant.existing(key, 'different terms'), { code: 'conflict' });
  for (const change of [{ block: 17 }, { txId: proposal.proposalId }, { noteId: transaction.txId }]) {
    receipt = { ...proof, ...change };
    await assert.rejects(grant.file(key), { code: 'unavailable' });
  }
  receipt = proof;
  assert.deepEqual(await grant.existing(key), { status: 'included', txId: proof.txId, block: proof.block });
  assert.equal(confirmDelivery.mock.callCount(), 0);
  await assert.rejects(grant.file(key), { code: 'denied' });
  assert.equal(confirmDelivery.mock.callCount(), 1);
  assert.deepEqual(await grant.acknowledge(key, file.noteId, await privatePaymentDigest(file.bytes)), { state: 'unavailable' });
});

test('a shared outbox cannot acknowledge a substituted operation after releasing the original note', async t => {
  const file = privateFile();
  const { noteId, bytes } = file;
  const fingerprint = await privateSendFingerprint(key, recipientId, faucetId, file.amount);
  const digest = await privatePaymentDigest(bytes);
  let operation: OperationHandle = transaction;
  const acknowledge = t.mock.fn(async () => {});
  const outbox = { save: unexpected, get: async () => ({ key, fingerprint, operation, file }), acknowledge };
  const session = { id: accountId, signal, getPrivateSendReceipt: async () => ({ noteId, block: 14, txId: transaction.txId }) };
  const grant = privateDelivery({ recipientId, outbox, confirmDelivery: () => true }, session, journal, signal, () => {});
  assert.equal((await grant.file(key)).state, 'ready');
  for (const replacement of [{ nonce: 2 }, { guardianCommitment: transaction.txId }, { txExpiresAt: 19 }]) {
    operation = { ...transaction, ...replacement };
    assert.deepEqual(await grant.acknowledge(key, noteId, digest), { state: 'unavailable' });
  }
  assert.equal(acknowledge.mock.callCount(), 0);
  operation = transaction;
  assert.deepEqual(await grant.acknowledge(key, noteId, digest), { state: 'acknowledged' });
  assert.equal(acknowledge.mock.callCount(), 1);
});

for (const observed of ['before release', 'during status'] as const) {
  test('private delivery retains the transaction first observed ' + observed, async t => {
    const file = privateFile();
    const fingerprint = await privateSendFingerprint(key, recipientId, faucetId, file.amount);
    const digest = await privatePaymentDigest(file.bytes);
    let operation: OperationHandle | undefined = observed === 'before release' ? transaction : proposal;
    const store = { ...journal, get: async () => operation && { fingerprint, operation } };
    const acknowledge = t.mock.fn(async () => {});
    const outbox = { save: unexpected, get: async () => ({ key, fingerprint, operation: proposal, file }), acknowledge };
    const session = { id: accountId, signal, getPrivateSendReceipt: async () => ({ noteId: file.noteId, block: 14, txId: transaction.txId }) };
    const confirmDelivery = t.mock.fn(() => true);
    const grant = privateDelivery({ recipientId, outbox, confirmDelivery }, session, store, signal, () => {});
    assert.equal((await grant.file(key)).state, 'ready');
    if (observed === 'during status') {
      operation = transaction;
      assert.deepEqual(await grant.existing(key, fingerprint), { status: 'included', txId: transaction.txId, block: 14 });
    }
    for (operation of [undefined, proposal, { ...transaction, txExpiresAt: 19 }]) {
      await assert.rejects(grant.existing(key, fingerprint), { code: 'unavailable' });
      assert.equal((await grant.file(key)).state, 'unavailable');
      assert.deepEqual(await grant.acknowledge(key, file.noteId, digest), { state: 'unavailable' });
    }
    assert.equal(confirmDelivery.mock.callCount(), 1);
    assert.equal(acknowledge.mock.callCount(), 0);
    operation = transaction;
    assert.equal((await grant.file(key)).state, 'ready');
    assert.equal(confirmDelivery.mock.callCount(), 2);
    assert.deepEqual(await grant.acknowledge(key, file.noteId, digest), { state: 'acknowledged' });
  });
}

const frameTest = entryContracts(source.attachPaymentFrame, packaged.attachPaymentFrame);
frameTest('losing a shared outbox after an included status cannot reopen a payment before delivery', async (t, attach) => {
  const { ask, element } = hostFrame(t, origin, 'https://wallet.example');
  const { requestId } = key;
  const file = privateFile();
  const fingerprint = await privateSendFingerprint(key, recipientId, faucetId, file.amount);
  const saved = { key, fingerprint, operation: proposal, file };
  let visible = true, interrupted = true;
  const outbox = { save: unexpected, async get() {
    if (interrupted) throw new Error('Outbox unavailable');
    return visible ? saved : undefined;
  }, acknowledge: unexpected };
  const reviewRequest = t.mock.fn(() => false);
  const prepareSend = t.mock.fn(unexpected);
  let row: SavedPayment | undefined;
  const publicTx = { ...transaction, nonce: 2, proposalId: '0x' + '66'.repeat(32), txId: '0x' + '77'.repeat(32) };
  const getPublicPaymentOutput = t.mock.fn(async () => ({ txId: publicTx.txId, block: 15,
    noteId: '0x' + '88'.repeat(32), bytes: Uint8Array.of(3, 5) }));
  const session = { id: accountId, address: accountId, tokenId: faucetId, signal, cancelReview() {},
    prepareSend, authorize: unexpected, getOperationStatus: unexpected, getPublicPaymentOutput,
    getPrivateSendReceipt: async () => ({ noteId: file.noteId, block: 14, txId: transaction.txId }) };
  const close = attach({ frame: element, expectedOrigin: origin, signal, session,
    journal: { ...journal, get: async () => row }, publicPaymentOutput: true,
    reviewRequest, confirmPayment: unexpected, privateP2idSend: {
      recipientId, outbox, confirmPayment: unexpected, confirmDisclosure: unexpected, confirmDelivery: unexpected,
    } });
  t.after(close);
  assert.equal((await ask({ method: 'connect', requiredFeatures: ['privateP2idSend', 'publicPaymentOutput'], expectedRecipientId: recipientId })).type, 'result');
  const result = async (fields: object) => {
    const reply = await ask({ ...fields, requestId });
    assert.equal(reply.type, 'result');
    return reply.result;
  };
  const request = { method: 'requestPrivatePayment', transaction: payment(accountId, recipientId, faucetId, 'private') };
  const included = { status: 'included', txId: transaction.txId, block: 14 };
  const lookup = await ask({ method: 'getPaymentStatus', requestId });
  assert.equal(lookup.type, 'error');
  interrupted = false;
  const replay = await ask({ method: 'requestPayment', requestId, transaction: payment(accountId, recipientId, faucetId) });
  assert.equal(reviewRequest.mock.callCount(), 0);
  assert.equal(replay.type, 'error');
  assert.equal(replay.code, 'unavailable');
  assert.deepEqual(await result({ method: 'getPaymentStatus' }), included);
  const publicReplay = await ask({ method: 'requestPayment', requestId, transaction: payment(accountId, recipientId, faucetId) });
  assert.equal(reviewRequest.mock.callCount(), 0);
  assert.equal(publicReplay.type, 'error');
  assert.equal(publicReplay.code, 'conflict');
  row = { fingerprint: await paymentFingerprint({ to: recipientId, faucetId, amount: 1n, visibility: 'public' }), operation: publicTx };
  assert.equal(await result({ method: 'getPublicPaymentOutput', txId: publicTx.txId,
    transaction: payment(accountId, recipientId, faucetId) }), null);
  assert.equal(getPublicPaymentOutput.mock.callCount(), 0);
  row = undefined;
  const digest = await privatePaymentDigest(file.bytes);
  assert.deepEqual(await result({ method: 'ackPrivatePaymentFile', noteId: file.noteId, digest }), { state: 'unavailable' });
  visible = false;
  const lost = await ask({ ...request, requestId });
  assert.equal(lost.type, 'error');
  assert.equal(lost.code, 'unavailable');
  assert.deepEqual(await result({ method: 'getPrivatePaymentFile' }), { state: 'unavailable' });
  visible = true;
  assert.deepEqual(await result(request), included);
  assert.equal(prepareSend.mock.callCount(), 0);
});

test('journal status cannot replace the funding observed in a restored private outbox', async () => {
  const file = privateFile();
  const fingerprint = await privateSendFingerprint(key, recipientId, faucetId, file.amount);
  const saved = { key, fingerprint, operation: proposal, file };
  const outbox = { save: unexpected, get: async () => saved, acknowledge: unexpected };
  const receipt = { noteId: file.noteId, block: 14, txId: transaction.txId };
  let reportedBlock = receipt.block;
  const session = { id: accountId, signal, getPrivateSendReceipt: async () => receipt, authorize: unexpected,
    getOperationStatus: async (operation: OperationHandle) => ({ status: 'confirmed' as const,
      receipt: { proposalId: operation.proposalId, txId: operation.txId, block: reportedBlock } }) };
  let row: SavedPayment | undefined;
  const store = { ...journal, get: async () => row };
  const delivery = privateDelivery({ recipientId, outbox, confirmDelivery: unexpected }, session, store, signal, () => {});
  const orders = createOrders({ ...context, session, send: { recipientId }, delivery, journal: store });
  const status = () => orders.getStatus(key.requestId, ['privateP2idSend']);
  const included = { status: 'included', txId: transaction.txId, block: 14 };
  assert.deepEqual(await status(), included);
  for (row of [{ fingerprint, denied: true as const }, { fingerprint, operation: { ...transaction, txId: proposal.proposalId } },
    { fingerprint, operation: { ...transaction, nonce: 2 } }]) {
    await assert.rejects(status(), { code: 'unavailable' });
    await assert.rejects(orders.place({ key, fingerprint }, unexpected), { code: 'unavailable' });
  }
  row = { fingerprint, operation: transaction };
  reportedBlock++;
  await assert.rejects(status(), { code: 'unavailable' });
  reportedBlock = receipt.block;
  assert.deepEqual(await status(), included);
  row = undefined;
  await assert.rejects(status(), { code: 'unavailable' });
});

test('a checkout cannot approve while the same invoice is being recovered from a shared outbox', async t => {
  const file = privateFile();
  const fingerprint = await privateSendFingerprint(key, recipientId, faucetId, file.amount);
  const outbox = { save: unexpected, get: async () => ({ key, fingerprint, operation: proposal, file }), acknowledge: unexpected };
  const lookup = deferred<void>(), finishLookup = deferred<void>(), deciding = deferred<void>(), finishDecision = deferred<void>();
  let row: SavedPayment | undefined, reads = 0;
  const store: PaymentJournal = { ...journal, async get() {
    if (++reads === 2) {
      lookup.resolve();
      await finishLookup.promise;
    }
    return row;
  }, async decide(_key, fingerprint, decision) {
    deciding.resolve();
    await finishDecision.promise;
    row = { fingerprint, ...decision };
    return true;
  } };
  const authorize = t.mock.fn(async () => {});
  const session = { id: accountId, signal, authorize, getOperationStatus: async () => ({ status: 'unknown' as const }),
    getPrivateSendReceipt: async () => ({ noteId: file.noteId, block: 14, txId: transaction.txId }) };
  const delivery = privateDelivery({ recipientId, outbox, confirmDelivery: unexpected }, session, store, signal, () => {});
  const orders = createOrders({ ...context, session, send: { recipientId }, delivery, journal: store });
  const order = { key, fingerprint: await paymentFingerprint({ to: recipientId, faucetId, amount: 1n, visibility: 'public' }) };
  const status = orders.getStatus(key.requestId, ['privateP2idSend']);
  await lookup.promise;
  const approve = t.mock.fn(() => orders.approve(order, review, () => true));
  const pay = async () => orders.place(order, approve);
  const attempt = pay().then(() => 'paid', (error: { code: string }) => error.code);
  await Promise.race([attempt, deciding.promise]);
  finishLookup.resolve();
  try { assert.deepEqual(await status, { status: 'included', txId: transaction.txId, block: 14 }); }
  finally { finishDecision.resolve(); }
  const outcome = await attempt;
  assert.equal(authorize.mock.callCount(), 0);
  assert.equal(approve.mock.callCount(), 0);
  assert.equal(outcome, 'busy');
  assert.equal(row, undefined);
  await assert.rejects(pay(), { code: 'conflict' });
});

test('private status lookups hold only their own invoice until the last read finishes, including a failure', async () => {
  const first = deferred<void>(), second = deferred<void>();
  let calls = 0;
  const store: PaymentJournal = { ...journal, async get({ requestId }): Promise<SavedPayment | undefined> {
    if (requestId !== key.requestId) return;
    if (++calls === 1) { await first.promise; return; }
    if (calls === 2) { await second.promise; throw new Error('Journal interrupted'); }
  } };
  const session = { id: accountId, authorize: unexpected, getOperationStatus: unexpected };
  const orders = createOrders({ ...context, session, send: { recipientId },
    journal: store, delivery: { ...delivery, existing: async () => undefined } });
  const a = orders.getStatus(key.requestId, ['privateP2idSend']);
  const b = orders.getStatus(key.requestId, ['privateP2idSend']);
  const place = (requestId: string) => orders.place({ key: { ...key, requestId }, fingerprint: 'f'.repeat(64) },
    async () => ({ status: 'pending' }));
  assert.deepEqual(await place('other'), { status: 'pending' });
  first.resolve();
  assert.deepEqual(await a, { status: 'unknown' });
  assert.throws(() => place(key.requestId), { code: 'busy' });
  second.resolve();
  await assert.rejects(b, /Journal interrupted/);
  assert.deepEqual(await place(key.requestId), { status: 'pending' });
});

test('after an interrupted outbox read only a successful private lookup opens that invoice for public review', async t => {
  const requestId = key.requestId;
  let offline = true;
  const get = t.mock.fn(async () => {
    if (offline) throw new Error('Outbox unavailable');
    return undefined;
  });
  const session = { id: accountId, signal, authorize: unexpected, getOperationStatus: unexpected, getPrivateSendReceipt: unexpected };
  const outbox = { save: unexpected, get, acknowledge: unexpected };
  const delivery = privateDelivery({ recipientId, outbox, confirmDelivery: unexpected }, session, journal, signal, () => {});
  const orders = createOrders({ ...context, session, send: { recipientId }, delivery, journal });
  const review = t.mock.fn(async () => ({ status: 'pending' as const }));
  const pay = (id: string) => orders.place({ key: { ...key, requestId: id }, fingerprint: 'f'.repeat(64) }, review);
  const retry = () => orders.getStatus(requestId, ['privateP2idSend']);
  await assert.rejects(retry(), /Outbox unavailable/);
  offline = false;
  assert.deepEqual(await orders.getStatus(requestId, []), { status: 'unknown' });
  await assert.rejects(pay(requestId), { code: 'unavailable' });
  assert.equal(review.mock.callCount(), 0);
  assert.deepEqual(await pay('independent'), { status: 'pending' });
  assert.equal(get.mock.callCount(), 1);
  assert.deepEqual(await retry(), { status: 'unknown' });
  assert.deepEqual(await pay(requestId), { status: 'pending' });
  assert.equal(get.mock.callCount(), 2);
  assert.equal(review.mock.callCount(), 2);
});
