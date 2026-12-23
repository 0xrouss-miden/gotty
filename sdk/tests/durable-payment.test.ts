import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { bytesToHex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { Address, MidenClient, NetworkId, RpcClient } from '@miden-sdk/miden-sdk';
import { EcdsaSigner } from '@openzeppelin/miden-multisig-client';
import { GuardianHttpError, type ExecutionDelta } from '@openzeppelin/guardian-client';
import { fromEip1193, fromTypedDataSigner, type OperationHandle, type Review } from '@gotty/miden';
import { MidenPilotWallet } from '@gotty/miden/miden';
import { openOrderDatabase, sqliteOrders } from '../examples/durable-orders/sqlite.ts';
import { checkSavedOrder, payOrCheckOrder } from '../guides/durable-payment.ts';
import { createGuardianFixture, useLocalProver } from './helpers/swap-fixture.ts';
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

test('a lost payment response and fresh device reuse the recorded order without another approval', async t => {
  const { db, open, close } = await database(t);
  const { accountFile, accountId, advance, chain, drafts, guardian, guardianApi, network, now,
    openDevice, owner, request, requestedToken } = await createGuardianFixture(t);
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
  const store = sqliteOrders(db, 'customer');
  // Wallets such as Bread supply a routed address. The order keeps that exact
  // spelling, even though the SDK review displays the canonical account address.
  const receiver = (await payer.accounts.create()).id();
  const recipient = Address.fromAccountId(receiver, 'BasicWallet').toBech32(NetworkId.testnet());
  const order = { id: 'checkout-1', accountId, recipient, usdcx: '0.000005' };
  const signal = new AbortController().signal;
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
  async function onFreshDevice() {
    const device = await openDevice(chain, accountFile);
    create.mock.mockImplementation(async () => device);
    t.mock.method(device, 'feeFaucetId', async () => requestedToken.id());
  }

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
