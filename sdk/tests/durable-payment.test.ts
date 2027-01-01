import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { bytesToHex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { Address, MidenClient, NetworkId, RpcClient } from '@miden-sdk/miden-sdk';
import { EcdsaSigner } from '@openzeppelin/miden-multisig-client';
import { GuardianHttpError, type DeltaProposalRequest, type ExecutionDelta } from '@openzeppelin/guardian-client';
import {
  fromEip1193, fromTypedDataSigner, ReviewPreflightError, WalletRequestError, type OperationHandle, type Review,
} from '@gotty/miden';
import { MidenPilotWallet } from '@gotty/miden/miden';
import { openOrderDatabase, sqliteOrders } from '../examples/durable-orders/sqlite.ts';
import { checkSavedOrder, payOrCheckOrder } from '../guides/durable-payment.ts';
import { createGuardianFixture } from './helpers/guardian-fixture.ts';
import { useLocalProver } from './helpers/native-execution.ts';
import { deferred } from './helpers/payment-frame.ts';

async function database(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'gotty-orders-'));
  const open = () => openOrderDatabase(join(directory, 'orders.db'));
  const db = open();
  let closed = false;
  function close() {
    if (!closed) db.close();
    closed = true;
  }
  t.after(async () => {
    close();
    await rm(directory, { recursive: true, force: true });
  });
  return { db, open, close };
}

test('one order and one proposal survive conflicting writers and a server restart', async t => {
  const { db, open, close } = await database(t);
  const signal = new AbortController().signal;
  const order = { id: 'order-one', accountId: '0x' + '11'.repeat(15), recipient: '0x' + '22'.repeat(15), usdcx: '0.01' };
  const handle: OperationHandle = { accountId: order.accountId, version: 1, network: 'testnet', nonce: 2,
    guardianCommitment: '0x' + '33'.repeat(32), proposalId: '0x' + '44'.repeat(32), scanFrom: 5 };
  const transaction = { ...handle, txId: '0x' + '55'.repeat(32), txExpiresAt: 19 };
  const one = sqliteOrders(db, 'customer');
  const other = open();
  const two = sqliteOrders(other, 'customer');
  try {
    const reader = { id: order.accountId, tokenId: order.recipient, signal,
      getOperationStatus: async () => ({ status: 'pending' } as const),
      getPublicPaymentOutput: async () => assert.fail('No transaction has been saved.'),
    };
    assert.deepEqual(await checkSavedOrder(reader, order, one), { status: 'not_started' });
    await assert.rejects(checkSavedOrder({ ...reader, id: order.recipient }, order, one), /original payer/);
    await assert.rejects(checkSavedOrder(reader, order, one, AbortSignal.abort()), { name: 'AbortError' });
    assert.deepEqual(await checkSavedOrder(reader, order, { load: async () => handle }),
      { status: 'proposal_only', proposalStatus: 'pending' });
    const caller = new AbortController();
    const lookup = deferred<{ status: 'pending' }>();
    const started = deferred<void>();
    const pending = checkSavedOrder({ ...reader, getOperationStatus() { started.resolve(); return lookup.promise; } },
      order, { load: async () => handle }, caller.signal);
    await started.promise;
    caller.abort();
    try { await assert.rejects(pending, { name: 'AbortError' }); }
    finally { lookup.resolve({ status: 'pending' }); }
    assert.equal(reader.signal.aborted, false);
    const abort = AbortSignal.abort();
    await assert.rejects(one.reserve(order, handle, abort), { name: 'AbortError' });
    await assert.rejects(one.reserve(order, transaction, signal), /original review/);
    await assert.rejects(one.update(order, transaction, signal), /Missing order/);
    await one.reserve(order, handle, signal);
    await assert.rejects(two.reserve(order, { ...handle, proposalId: '0x' + '66'.repeat(32) }, signal), /already reserved/);
    await assert.rejects(two.reserve({ ...order, id: 'order-two' }, handle, signal), /already reserved/);
    for (const change of [{ recipient: 'changed' }, { usdcx: '1' }, { accountId: 'changed' }]) {
      await assert.rejects(two.load({ ...order, ...change }, signal), /differs/);
    }
    assert.equal(await sqliteOrders(other, 'another').load(order, signal), null);
    await assert.rejects(two.update(order, { ...transaction, scanFrom: 8 }, signal), /conflicts/);
    assert.equal(other.prepare('PRAGMA busy_timeout').get()?.timeout, 250);
    db.exec('BEGIN IMMEDIATE');
    try {
      await assert.rejects(two.update(order, transaction, signal), /database is locked/);
    } finally { db.exec('ROLLBACK'); }
    assert.deepEqual(await two.load(order, signal), handle);

    // Interleave the second connection after the first read but before its SQL
    // update. A sequential update would only exercise the earlier merge check.
    const winner = other.prepare('UPDATE gotty_orders SET operation = ? WHERE order_id = ?');
    let competed = false;
    const stale = {
      ...transaction,
      get txId() {
        if (!competed) {
          competed = true;
          assert.equal(winner.run(JSON.stringify(transaction), order.id).changes, 1);
        }
        return '0x' + '77'.repeat(32);
      },
    };
    await assert.rejects(one.update(order, stale, signal), /Another device updated/);
    assert.ok(competed);
    assert.deepEqual(await two.load(order, signal), transaction);
    assert.equal(await two.denyUnsigned!(order, handle, signal), false);
    await two.update(order, transaction, signal);
    await one.update(order, handle, signal);
    await assert.rejects(one.update(order, { ...transaction, txId: '0x' + '77'.repeat(32) }, signal), /conflicts/);
  } finally { other.close(); close(); }
  const restarted = open();
  try {
    const again = sqliteOrders(restarted, 'customer');
    assert.deepEqual(await again.load(order, signal), transaction);
    restarted.exec("UPDATE gotty_orders SET proposal = 'wrong'");
    await assert.rejects(again.load(order, signal), /proposal differs/);
  } finally { restarted.close(); }
});

async function localInvoice(t: TestContext) {
  const fixture = await createGuardianFixture(t);
  const { accountFile, accountId, chain, network, openDevice, owner, requestedToken } = fixture;
  const payer = await openDevice(chain, accountFile);
  const create = t.mock.method(MidenClient, 'create', async () => payer);
  const openWallet = MidenPilotWallet.open;
  t.mock.method(MidenPilotWallet, 'open', (...args: Parameters<typeof openWallet>) => {
    args[0] = network;
    return openWallet(...args);
  });
  t.mock.method(payer, 'feeFaucetId', async () => requestedToken.id());
  t.mock.method(globalThis, 'fetch', () => assert.fail('The payment must remain on the mock chain'));
  const signer = privateKeyToAccount(bytesToHex(owner.serialize().subarray(1)));
  // Wallets such as Bread supply a routed address. The order keeps that exact
  // spelling, even though the SDK review displays the canonical account address.
  const receiver = (await payer.accounts.create()).id();
  const recipient = Address.fromAccountId(receiver, 'BasicWallet').toBech32(NetworkId.testnet());
  const order = { id: 'checkout-1', accountId, recipient, usdcx: '0.000005' };
  const signal = new AbortController().signal;
  async function onFreshDevice() {
    const device = await openDevice(chain, accountFile);
    create.mock.mockImplementation(async () => device);
    t.mock.method(device, 'feeFaucetId', async () => requestedToken.id());
    return device;
  }
  return { ...fixture, signer, create, order, signal, receiver, payer, onFreshDevice };
}

const accountFailures = {
  refused: new WalletRequestError('wallet_request_rejected', 4001, { code: 4001 }),
  unsupported: new WalletRequestError('wallet_method_unsupported', 4200, { code: 4200 }),
  interrupted: new DOMException('Provider canceled the lookup', 'AbortError'),
};

for (const [reason, failure] of Object.entries(accountFailures)) for (const timing of ['before', 'after']) {
  test('a failed account lookup ' + timing + ' signing keeps the order pending (' + reason + ')', async t => {
    const { db } = await database(t);
    const { signer, order, signal, post } = await localInvoice(t);
    const store = sqliteOrders(db, 'customer');
    let approved: Review | undefined, signatures = 0;
    const wallet = fromEip1193({ address: signer.address, provider: {
      async request(request) {
        if (request.method === 'eth_accounts') {
          if (approved && (timing === 'before' || signatures)) throw failure;
          return [signer.address];
        }
        const data = JSON.parse(request.params[1]);
        if (data.primaryType === 'MidenTransaction') signatures++;
        return signer.signTypedData(data);
      },
    } });
    const writes = post.mock.callCount();
    await assert.rejects(payOrCheckOrder({ wallet, order, store, signal, async confirm(review) {
      approved = review;
      return true;
    } }), error => {
      if (timing === 'before') {
        assert.ok(error instanceof ReviewPreflightError);
        assert.equal(error.code, 'review_wallet_unavailable');
        assert.equal(error.unsignedProposalId, approved?.id);
      } else {
        assert.ok(error instanceof Error && !('unsignedProposalId' in error));
        assert.ok((reason === 'refused' ? error.cause : error) === failure);
      }
      return true;
    });
    assert.ok(approved);
    assert.equal(signatures, timing === 'before' ? 0 : 1);
    assert.deepEqual(await store.load(order, signal), approved.operation);
    assert.equal(post.mock.callCount(), writes);
  });
}

test('a lost payment response and fresh device reuse the recorded order without another approval', async t => {
  const { db, open, close } = await database(t);
  const { accountId, advance, drafts, guardian, guardianApi, now, request, signer, create, order,
    signal, receiver, payer, onFreshDevice } = await localInvoice(t);
  const store = sqliteOrders(db, 'customer');
  const { recipient } = order;
  let signatures = 0;
  const wallet = fromTypedDataSigner({ address: signer.address, async signTypedData(data) {
    if (data.primaryType === 'MidenTransaction') {
      assert.equal((await store.load(order, signal) as OperationHandle).proposalId, review.id);
      signatures++;
    }
    return signer.signTypedData(data);
  } });
  const opts = { wallet, signal, order, store };
  assert.deepEqual(await payOrCheckOrder(opts), { status: 'not_started' });
  assert.equal(create.mock.callCount(), 0);
  const broken = new Error('Reservation refused');
  for (const choice of ['decline', 'unavailable']) {
    await onFreshDevice();
    const pay = payOrCheckOrder({ ...opts, confirm: async () => choice !== 'decline',
      store: { ...store, async reserve() { throw broken; } } });
    if (choice === 'decline') assert.deepEqual(await pay, { status: 'declined' });
    else await assert.rejects(pay, error => error === broken);
    assert.equal(await store.load(order, signal), null);
    assert.equal(signatures, 0);
  }
  await t.test('switching wallet ends a stalled confirmation without recording a refusal or reserving funds', async () => {
    await onFreshDevice();
    const switched = new AbortController();
    const opened = deferred<AbortSignal>();
    const dialog = deferred<boolean>();
    const waiting = payOrCheckOrder({ ...opts, signal: switched.signal, confirm: (_review, active) => {
      opened.resolve(active);
      return dialog.promise;
    } });
    const lifetime = await opened.promise;
    switched.abort();
    await assert.rejects(waiting, { name: 'AbortError' });
    assert.ok(lifetime.aborted);
    dialog.resolve(false);
    assert.equal(await store.load(order, signal), null);
    assert.equal(signatures, 0);
  });
  await t.test('an offline spending refusal closes the reservation without reopening a wallet after reload', async t => {
    await onFreshDevice();
    const invoice = { ...order, id: 'wallet-refused' };
    const refusal = Object.assign(new Error('Refused'), { code: 4001 });
    const declining = fromTypedDataSigner({ address: signer.address, async signTypedData(data) {
      if (data.primaryType === 'MidenTransaction') throw refusal;
      return signer.signTypedData(data);
    } });
    const confirm = t.mock.fn(async () => true);
    assert.deepEqual(await payOrCheckOrder({ ...opts, order: invoice, wallet: declining, confirm }), { status: 'declined' });
    assert.equal(await store.load(invoice, signal), 'declined');
    const count = create.mock.callCount();
    assert.deepEqual(await payOrCheckOrder({ ...opts, order: invoice, confirm }), { status: 'declined' });
    assert.equal(create.mock.callCount(), count);
    assert.equal(confirm.mock.callCount(), 1);
    assert.equal(signatures, 0);
    // Older stores cannot persist a terminal refusal. A read-only reservation is still safe.
    const legacy = { ...order, id: 'legacy' };
    await onFreshDevice();
    await assert.rejects(payOrCheckOrder({ ...opts, order: legacy, wallet: declining, confirm,
      store: { ...store, denyUnsigned: undefined } }), { code: 'wallet_request_rejected' });
    await onFreshDevice();
    t.mock.method(guardianApi, 'getDelta', async () => {
      throw new GuardianHttpError(404, 'Not found', JSON.stringify({
        code: 'delta_not_found', message: 'No delta', meta: { retryable: false },
      }));
    });
    const outcome = await payOrCheckOrder({ ...opts, order: legacy, confirm });
    assert.equal(outcome.status, 'proposal_only');
    assert.equal(confirm.mock.callCount(), 2);
    assert.equal(signatures, 0);
  });

  create.mock.mockImplementation(async () => payer);
  let review: Review;
  const ack = new EcdsaSigner(guardian);
  t.mock.method(guardianApi, 'pushDelta', async (delta: ExecutionDelta) => ({ accountId, nonce: delta.nonce,
    ackScheme: 'ecdsa', ackPubkey: ack.publicKey, ackSig: await ack.signCommitment(review.id) }));
  useLocalProver(t, payer);
  const reference = (await payer.transactions.captureAnchor(request)).blockHeader();
  const authorize = MidenPilotWallet.prototype.authorize;
  const lost = new Error('Lost response after submission');
  let block: number | undefined;
  const drop = t.mock.method(MidenPilotWallet.prototype, 'authorize', async function (
    this: MidenPilotWallet, ...args: Parameters<typeof authorize>
  ) {
    await authorize.apply(this, args);
    // Record what the network accepted before the browser session is destroyed.
    const saved = await store.load(order, signal) as OperationHandle;
    assert.ok(saved.txId);
    await advance(payer);
    const tx = (await payer.transactions.list()).find(item => item.id().toHex() === saved.txId)!;
    block = tx.transactionStatus().getBlockNum()!;
    const tip = (await payer.transactions.captureAnchor(request)).blockHeader();
    const canonical = { ...drafts.get(saved.proposalId)!, newCommitment: tx.finalAccountState().toHex(),
      status: { status: 'canonical' as const, timestamp: now } };
    t.mock.method(guardianApi, 'getDelta', async () => canonical);
    t.mock.method(RpcClient.prototype, 'getBlockHeaderByNumber', async (height?: number) => height === reference.blockNum() ? reference : tip);
    t.mock.method(RpcClient.prototype, 'syncTransactions', async () => [
      { id: () => tx.id(), accountId: () => tx.accountId(), blockNum: () => block },
    ]);
    throw lost;
  });
  const confirm = t.mock.fn(async (value: Review) => {
    assert.equal(value.kind, 'send');
    const displayed = Address.fromBech32(value.recipient);
    assert.equal(displayed.accountId().toString(), receiver.toString());
    assert.equal(displayed.toNoteTag().asU32(), Address.fromBech32(recipient).toNoteTag().asU32());
    review = value;
    return true;
  });
  await assert.rejects(payOrCheckOrder({ ...opts, confirm }), error => error === lost);
  drop.mock.restore();
  const operation = await store.load(order, signal) as OperationHandle;
  assert.ok(operation.txId);
  close();
  assert.ok(block);
  const reopened = open();
  try {
    const secondWallet = fromEip1193({ address: signer.address, provider: {
      async request(request) {
        if (request.method === 'eth_accounts') return [signer.address];
        const data = JSON.parse(request.params[1]);
        assert.notEqual(data.primaryType, 'MidenTransaction', 'Recovery must never request another payment');
        return signer.signTypedData(data);
      },
    } });
    const resume = { ...opts, wallet: secondWallet, store: sqliteOrders(reopened, 'customer'), confirm };
    await t.test('a missing index response leaves the same checkpoint for another device', async t => {
      await onFreshDevice();
      const view = new AbortController();
      const scans = t.mock.method(RpcClient.prototype, 'syncTransactions', async () => {
        setImmediate(() => view.abort());
        throw new Error('RPC unavailable');
      });
      await assert.rejects(payOrCheckOrder({ ...resume, signal: view.signal }), { name: 'AbortError' });
      assert.equal(scans.mock.callCount(), 1);
      assert.deepEqual(await resume.store.load(order, signal), operation);
    });
    await t.test('an included transaction alone cannot verify payment of the invoice', async t => {
      await onFreshDevice();
      t.mock.method(MidenPilotWallet.prototype, 'getPublicPaymentOutput', async () => null);
      assert.deepEqual(await payOrCheckOrder(resume), { status: 'unverified' });
    });
    await onFreshDevice();
    const result = await payOrCheckOrder(resume);
    assert.deepEqual(result, { status: 'included', receipt: { proposalId: operation.proposalId, txId: operation.txId, block } });
    assert.equal(signatures, 1);
    assert.equal(confirm.mock.callCount(), 1);
  } finally { reopened.close(); }
});

test('each payment interruption reopens just the original order in a clean session', async t => {
  const { accountId, advance, commitment, controls, drafts, guardian, guardianApi, now, order, post, request,
    signal, signer, onFreshDevice } = await localInvoice(t);
  const ack = new EcdsaSigner(guardian);
  const stages = [
    'reservation reply', 'spending signature reply', 'approval publication reply', 'Guardian execution reply',
    'local execution', 'proof', 'transaction write', 'transaction write reply', 'submission reply', 'local apply',
  ] as const;
  type Stage = typeof stages[number];

  for (const stage of stages) await t.test(stage, async t => {
    const { db, close, open } = await database(t);
    const store = sqliteOrders(db, 'customer');
    const device = await onFreshDevice();
    const reference = (await device.transactions.captureAnchor(request)).blockHeader();
    const seen: Stage[] = [];
    function step(current: Stage) {
      seen.push(current);
      if (current === stage) throw new Error('Interrupted at ' + stage);
    }
    let review: Review;
    const confirm = t.mock.fn(async (value: Review) => { review = value; return true; });
    let spendingPrompts = 0;
    const wallet = fromTypedDataSigner({ address: signer.address, async signTypedData(data) {
      if (data.primaryType !== 'MidenTransaction') return signer.signTypedData(data);
      spendingPrompts++;
      assert.deepEqual(await store.load(order, signal), review.operation);
      const signature = await signer.signTypedData(data);
      step('spending signature reply');
      return signature;
    } });

    // Lose the response after the service accepted the signature. Its immediate follow-up read also fails.
    t.mock.method(guardianApi, 'pushDeltaProposal', async (proposal: DeltaProposalRequest) => {
      const result = await post(proposal);
      if (stage === 'approval publication reply') controls.loseRead = true;
      step('approval publication reply');
      return result;
    });
    t.mock.method(guardianApi, 'pushDelta', async (delta: ExecutionDelta) => {
      const ackSig = await ack.signCommitment(review.id);
      step('Guardian execution reply');
      return { accountId, nonce: delta.nonce, ackScheme: 'ecdsa', ackPubkey: ack.publicKey, ackSig };
    });
    const execute = device.transactions.executeRequest.bind(device.transactions);
    let landed: { txId: string; block: number; newCommitment: string } | undefined;
    t.mock.method(device.transactions, 'executeRequest', async (...args: Parameters<typeof execute>) => {
      step('local execution');
      const execution = await execute(...args);
      const prove = execution.prove.bind(execution);
      t.mock.method(execution, 'prove', async () => {
        step('proof');
        const proven = await prove(); // MockChain's local prover.
        const submit = proven.submit.bind(proven);
        t.mock.method(proven, 'submit', async () => {
          const saved = await store.load(order, signal) as OperationHandle;
          const txId = proven.proof.id().toHex();
          assert.deepEqual(saved, { ...review.operation, txId, txExpiresAt: proven.proof.expirationBlockNumber() });
          const accepted = await submit();
          // Observe the block without applying the result to the payer's local store.
          await advance(device);
          landed = { txId, block: await device.getSyncHeight(),
            newCommitment: accepted.result.executedTransaction().finalAccountHeader().to_commitment().toHex() };
          step('submission reply');
          t.mock.method(accepted, 'apply', async () => step('local apply'));
          return accepted;
        });
        return proven;
      });
      return execution;
    });

    await assert.rejects(payOrCheckOrder({ wallet, order, signal, confirm, store: {
      ...store,
      async reserve(...args) { await store.reserve(...args); step('reservation reply'); },
      async update(...args) {
        step('transaction write');
        await store.update(...args);
        step('transaction write reply');
      },
    } }));
    const expected = stages.slice(0, stages.indexOf(stage) + 1);
    assert.deepEqual(seen, expected);
    close();

    // Only the server database and service evidence survive. The next client has no proof, note or local transaction.
    const reopened = open();
    try {
      const recovered = sqliteOrders(reopened, 'customer');
      const saved = await recovered.load(order, signal) as OperationHandle;
      assert.equal(saved.proposalId, review!.id);
      assert.equal(Boolean(saved.txId), seen.includes('transaction write reply'));
      if (!saved.txId) assert.deepEqual(saved, review!.operation);
      const candidate = seen.includes('Guardian execution reply');
      t.mock.method(guardianApi, 'getDelta', async () => {
        if (!candidate) throw new GuardianHttpError(404, 'Not found', JSON.stringify({
          code: 'delta_not_found', message: 'No delta', meta: { retryable: false },
        }));
        return { ...drafts.get(saved.proposalId)!, newCommitment: landed?.newCommitment,
          status: { status: landed ? 'canonical' : saved.txId ? 'discarded' : 'candidate', timestamp: now } };
      });
      // For a committed checkpoint with a lost write response, observe a complete missed window.
      t.mock.method(guardianApi, 'getCanonicalNonce', async () => ({ accountId, nonce: saved.nonce - 1, commitment }));
      t.mock.method(RpcClient.prototype, 'getBlockHeaderByNumber', async (height?: number) =>
        height === reference.blockNum() || !saved.txId ? reference : { blockNum: () => landed?.block ?? saved.txExpiresAt! + 1 });
      t.mock.method(RpcClient.prototype, 'syncTransactions', async () => landed ? [{
        id: () => ({ toHex: () => landed!.txId }), blockNum: () => landed!.block, accountId: () => ({ toString: () => accountId }),
      }] : []);
      const fresh = await onFreshDevice();
      assert.equal((await fresh.transactions.list()).length, 0);
      const result = await payOrCheckOrder({ wallet, order, signal, confirm, store: recovered });
      if (landed) {
        assert.deepEqual(result, { status: 'included', receipt: { proposalId: saved.proposalId, txId: landed.txId, block: landed.block } });
      } else if (saved.txId) {
        assert.deepEqual(result, { status: 'expired' });
      } else {
        assert.deepEqual(result, { status: 'proposal_only', proposalStatus: candidate ? 'pending' : 'unknown' });
      }
      assert.equal(confirm.mock.callCount(), 1);
      assert.equal(spendingPrompts, stage === 'reservation reply' ? 0 : 1);
      assert.deepEqual(seen, expected, 'Recovery must not repeat any spending, proving or submission step.');
      assert.deepEqual(await recovered.load(order, signal), saved);
    } finally { reopened.close(); }
  });
});

test('the SQLite store preserves a legacy order and reserves the same identifiers on Mainnet independently', async t => {
  const { midenMainnet } = await import('@gotty/miden');
  const { db, close } = await database(t);
  const signal = new AbortController().signal;
  const order = { id: 'customer-order', accountId: '0x' + '11'.repeat(15), recipient: '0x' + '22'.repeat(15), usdcx: '0.01' };
  const handle = { accountId: order.accountId, version: 1, network: 'testnet', nonce: 2,
    guardianCommitment: '0x' + '33'.repeat(32), proposalId: '0x' + '44'.repeat(32), scanFrom: 5 } as const;
  const scope = { network: 'mainnet', genesisCommitment: midenMainnet.genesisCommitment } as const;
  const main = { ...order, ...scope };
  const request = { ...handle, ...scope, version: 2 } as const;
  const store = sqliteOrders(db, 'customer');
  try {
    await store.reserve(order, handle, signal);
    assert.equal(await store.load(main, signal), null);
    await assert.rejects(store.reserve(main, handle, signal));
    await assert.rejects(store.load({ ...main, genesisCommitment: handle.proposalId }, signal));
    await store.reserve(main, request, signal);
    await assert.rejects(store.update(order, request, signal));
    assert.deepEqual(await store.load(main, signal), request);
    assert.equal(await store.denyUnsigned!(main, request, signal), true);
    assert.deepEqual(await store.load(order, signal), handle);
    const reader = { id: order.accountId, tokenId: order.recipient, signal,
      getOperationStatus: async () => ({ status: 'pending' } as const),
      getPublicPaymentOutput: async () => assert.fail('No transaction has been saved.'),
    };
    await assert.rejects(checkSavedOrder(reader, main, store), /network/);
    await assert.rejects(checkSavedOrder({ ...reader, network: 'mainnet' }, main, store), /network/);
    assert.deepEqual(await checkSavedOrder({ ...reader, ...scope }, main, store), { status: 'declined' });

    const payment = { ...request, txId: '0x' + '66'.repeat(32), txExpiresAt: 12 };
    const receipt = { ...scope, proposalId: payment.proposalId, txId: payment.txId, block: 6 };
    const status = { status: 'confirmed', receipt } as const;
    const raw = { txId: payment.txId, block: 6, noteId: '0x' + '77'.repeat(32), bytes: new Uint8Array() };
    const mainReader = { ...reader, ...scope, getOperationStatus: async () => status };
    const saved = { load: async () => payment };
    for (const output of [raw, { ...raw, ...scope, genesisCommitment: payment.txId }]) {
      assert.deepEqual(await checkSavedOrder({ ...mainReader, getPublicPaymentOutput: async () => output }, main, saved),
        { status: 'unverified' });
    }
    assert.deepEqual(await checkSavedOrder({ ...mainReader, getPublicPaymentOutput: async () => ({ ...raw, ...scope }) },
      main, saved), { status: 'included', receipt });
  } finally { close(); }
});
