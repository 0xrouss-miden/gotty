import assert from 'node:assert/strict';
import { setImmediate as nextTurn } from 'node:timers/promises';
import type { TestContext } from 'node:test';
import type { MidenConsumeTransaction, MidenSendTransaction, MidenTransaction } from '@miden-sdk/miden-wallet-adapter-base';
import { BaseWalletAdapter, WalletReadyState } from '@miden-sdk/miden-wallet-adapter-base/dist/adapter.js';
import { WalletNotConnectedError, WalletTransactionError } from '@miden-sdk/miden-wallet-adapter-base/dist/errors.js';
import { AllowedPrivateData, PrivateDataPermission, WalletAdapterNetwork } from '@miden-sdk/miden-wallet-adapter-base/dist/types.js';
import { bech32m } from '@scure/base';
import type { GottyPaymentStatusError, GottyPrivateClaim, GottyWalletAdapterOptions } from '../src/wallet-adapter.ts';
import * as source from '../src/wallet-adapter.ts';
import * as packaged from '@gotty/miden/wallet-adapter';
import { paymentDisconnect, paymentError, paymentReply, privateFileReply } from '../src/dapp/protocol.ts';
import { captureReports } from './helpers/notification-reports.ts';
import { entryContracts } from './helpers/entry-contracts.ts';
import { deferred, merchantFrame, wallet } from './helpers/payment-frame.ts';

const adapterTest = entryContracts(source, packaged);

// Independently generated AccountId / Address pairs from the browser MockChain fixture.
const payer = { id: '0x9aa0b2fbbbf70d416310f9553d4772', address: 'mtst1azd2pvhmh0ms6strzru42028wgcddq9t' };
const recipient = 'mtst1aq04fhkpkyrxlsfqeuj7n4nnrg7fhlmu';
const faucet = 'mtst1aqznwjaw5uy8h5g7r6rqav9knq3r3uw6';
const send: MidenSendTransaction = { senderAddress: payer.id, recipientAddress: recipient, faucetId: faucet, noteType: 'public', amount: 10 };
const scope = [PrivateDataPermission.UponRequest, WalletAdapterNetwork.Testnet, AllowedPrivateData.None] as const;
const included = { status: 'included', txId: '0x' + 'ab'.repeat(32), block: 47 } as const;

async function selectAdapter(t: TestContext, GottyWalletAdapter: typeof source.GottyWalletAdapter,
  getRequestId: GottyWalletAdapterOptions['getRequestId'], publicPaymentOutput?: GottyWalletAdapterOptions['publicPaymentOutput']) {
  const adapter = new GottyWalletAdapter({ hostOrigin: wallet, getRequestId, publicPaymentOutput });
  t.after(() => adapter.disconnect());
  const frame = merchantFrame(t);
  const connecting = adapter.connect(...scope);
  frame.receive(paymentReply(frame.sent[0], { address: payer.address, network: 'testnet',
    ...(publicPaymentOutput && { features: ['publicPaymentOutput'] as const }) }));
  await connecting;
  return { ...frame, adapter };
}

adapterTest('official selection requires a supported public grant, reflects its address and releases on host revocation', async (t, { GottyWalletAdapter }) => {
  const adapter = new GottyWalletAdapter({ hostOrigin: wallet, getRequestId: () => 'invoice' });
  assert.ok(adapter instanceof BaseWalletAdapter);
  assert.equal(adapter.readyState, WalletReadyState.Unsupported);
  const { sent, receive } = merchantFrame(t);
  assert.equal(adapter.readyState, WalletReadyState.Loadable);
  assert.equal(adapter.connected, false);
  // WalletProvider discovers these capabilities with the `in` operator, including the prototype.
  for (const method of ['waitForTransaction', 'signBytes', 'requestAssets', 'requestConsume', 'requestPrivateNotes', 'receivePrivatePayment']) {
    assert.equal(method in adapter, false);
  }
  await assert.rejects(adapter.connect(PrivateDataPermission.Auto, scope[1], scope[2]), { name: 'WalletPrivateDataPermissionError' });
  await assert.rejects(adapter.connect(scope[0], scope[1], AllowedPrivateData.Assets), { name: 'WalletPrivateDataPermissionError' });
  await assert.rejects(adapter.connect(scope[0], WalletAdapterNetwork.Localnet), { name: 'WalletConnectionError' });
  assert.equal(sent.length, 0);
  const events: unknown[] = [];
  adapter.on('connect', (address, allowed) => events.push([address, allowed, adapter.connecting]));
  adapter.on('disconnect', () => events.push('disconnect'));
  const first = adapter.connect(...scope), second = adapter.connect(...scope);
  assert.equal(adapter.connecting, true);
  assert.deepEqual(sent.map(message => message.method), ['connect']);
  const hello = sent[0];
  assert.equal(hello.version, 1);
  receive(paymentReply(hello, { address: payer.address, network: 'testnet' }));
  await Promise.all([first, second]);
  assert.equal(adapter.address, payer.address);
  assert.equal(adapter.connected, true);
  assert.equal(adapter.publicKey, null);
  assert.deepEqual(events, [[payer.address, AllowedPrivateData.None, false]]);
  receive(paymentDisconnect(hello.nonce));
  await adapter.disconnect();
  assert.equal(adapter.address, null);
  assert.deepEqual(events, [[payer.address, AllowedPrivateData.None, false], 'disconnect']);
  await assert.rejects(adapter.getPaymentStatus('invoice'), WalletNotConnectedError);
  Object.defineProperty(window, 'parent', { configurable: true, value: window });
  assert.equal(adapter.readyState, WalletReadyState.Unsupported);
  await assert.rejects(adapter.connect(...scope), { name: 'WalletNotReadyError' });
  assert.deepEqual(sent.map(message => message.method), ['connect']);
});

adapterTest('WalletProvider asset discovery honors the selected scope without spending methods or an implicit upgrade', async (t, { GottyWalletAdapter }) => {
  const adapter = new GottyWalletAdapter({ hostOrigin: wallet, fungibleAssets: true });
  t.after(() => adapter.disconnect());
  const frame = merchantFrame(t);
  assert.equal(typeof adapter.requestAssets, 'function');
  for (const method of ['requestSend', 'requestTransaction', 'getPaymentStatus', 'requestConsume']) assert.equal(method in adapter, false);
  for (const mask of [AllowedPrivateData.Notes, AllowedPrivateData.Assets | AllowedPrivateData.Storage, AllowedPrivateData.All]) {
    await assert.rejects(adapter.connect(scope[0], scope[1], mask), { name: 'WalletPrivateDataPermissionError' });
  }
  await assert.rejects(adapter.connect(PrivateDataPermission.Auto, scope[1], AllowedPrivateData.Assets), { name: 'WalletPrivateDataPermissionError' });
  assert.equal(frame.sent.length, 0);

  const granted: (AllowedPrivateData | undefined)[] = [];
  adapter.on('connect', (_address, allowed) => granted.push(allowed));
  const addressOnly = adapter.connect(...scope);
  const first = frame.sent[0];
  assert.equal(first.version, 1);
  frame.receive(paymentReply(first, { address: payer.address, network: 'testnet' }));
  await addressOnly;
  await assert.rejects(adapter.requestAssets(), { name: 'WalletPrivateDataPermissionError' });
  await assert.rejects(adapter.connect(scope[0], scope[1], AllowedPrivateData.Assets), { name: 'WalletPrivateDataPermissionError' });
  assert.deepEqual(frame.sent.map(m => m.method), ['connect']);
  await adapter.disconnect();

  const forAssets = adapter.connect(scope[0], scope[1], AllowedPrivateData.Assets);
  await assert.rejects(adapter.connect(...scope), { name: 'WalletPrivateDataPermissionError' });
  const hello = frame.sent.at(-1)!;
  assert.ok(hello.version === 2 && hello.method === 'connect');
  assert.deepEqual(hello.requiredFeatures, ['fungibleAssets']);
  frame.receive(paymentReply(hello, { address: payer.address, network: 'testnet', features: ['fungibleAssets'] }));
  await forAssets;
  assert.deepEqual(granted, [AllowedPrivateData.None, AllowedPrivateData.Assets]);
  assert.deepEqual(frame.sent.map(m => m.method), ['connect', 'disconnect', 'connect']);
  const denied = adapter.requestAssets();
  const request = frame.sent.at(-1)!;
  assert.equal(request.method, 'requestAssets');
  frame.ports.get(request.messageId)!.postMessage({ ...request, type: 'error', code: 'denied' });
  await assert.rejects(denied, { name: 'WalletPrivateDataPermissionError' });
});

adapterTest('the faucet returned by a balance read can be used in a send and a private claim', async (t, { GottyWalletAdapter }) => {
  const expectedIssuer = '0x4cbdcaffe75f0a317482224dae6436';
  const adapter = new GottyWalletAdapter({
    hostOrigin: wallet, fungibleAssets: true, getRequestId: () => 'purchase',
    privateP2idClaim: { getRequestId: claim => { assert.equal(claim.faucetId, expectedIssuer); return 'payout'; } },
  });
  t.after(() => adapter.disconnect());
  const frame = merchantFrame(t);
  const opening = adapter.connect(scope[0], scope[1], AllowedPrivateData.Assets);
  frame.receive(paymentReply(frame.sent[0], { address: payer.address, network: 'testnet', features: ['privateP2idClaim', 'fungibleAssets'] }));
  await opening;
  const reading = adapter.requestAssets();
  const request = frame.sent.at(-1)!;
  frame.ports.get(request.messageId)!.postMessage({ ...request, type: 'result',
    result: [{ faucetId: 'mtst1apxtmjhlua0s5vt5sg3ymtnyxclasaf0_qr7qqq9wr6w', amount: '11' }] });
  const [{ faucetId }] = await reading;
  const payout = { noteId: '0x' + 'ab'.repeat(32), faucetId, amount: 3, noteType: 'private' as const, noteBytes: 'AQI=' };
  for (const [method, submit] of [
    ['requestPayment', () => adapter.requestSend({ ...send, faucetId })],
    ['requestPrivateClaim', () => adapter.requestConsume!(payout)],
  ] as const) {
    const result = submit().catch((error: unknown) => error);
    await nextTurn();
    const message = frame.sent.at(-1)!;
    assert.equal(message.method, method);
    frame.receive(paymentReply(message, { status: 'denied' }));
    assert.equal((await result as GottyPaymentStatusError).status, 'denied');
  }
});

adapterTest('the adapter scopes private purchase and payout failures to their own saved IDs', async (t, { GottyWalletAdapter, GottyPaymentStatusError, GottyPrivateClaimUnavailableError }) => {
  const purchase = t.mock.fn(() => 'purchase');
  const adapter = new GottyWalletAdapter({
    hostOrigin: wallet, getRequestId: () => assert.fail('Unexpected public purchase'),
    privateP2idSend: { recipientId: recipient, getRequestId: purchase },
    privateP2idClaim: { getRequestId: () => 'payout' },
  });
  t.after(() => adapter.disconnect());
  const frame = merchantFrame(t);
  const opening = adapter.connect(...scope);
  const hello = frame.sent[0];
  assert.ok(hello.version === 2 && hello.method === 'connect' && hello.expectedRecipientId);
  frame.receive(paymentReply(hello, { address: payer.address, network: 'testnet', features: hello.requiredFeatures,
    expectedRecipientId: hello.expectedRecipientId }));
  await opening;
  const payment = { ...send, noteType: 'private' } as const;
  await assert.rejects(adapter.requestSend({ ...payment, recipientAddress: payer.id }), WalletTransactionError);
  assert.equal(purchase.mock.callCount(), 0);
  for (const [failure, status] of [['unavailable', 'unknown'], ['denied', 'denied']] as const) {
    const attempt = adapter.requestSend(payment);
    await nextTurn();
    const request = frame.sent.at(-1)!;
    assert.equal(request.method, 'requestPrivatePayment');
    assert.equal(request.requestId, 'purchase');
    frame.receive(paymentError(request, failure));
    await assert.rejects(attempt, error => error instanceof GottyPaymentStatusError &&
      error.requestId === request.requestId && error.status === status);
  }
  const payout = adapter.requestConsume!({
    faucetId: faucet, noteId: '0x' + 'ab'.repeat(32), noteType: 'private', amount: 10, noteBytes: 'AQI=',
  });
  await nextTurn();
  const claim = frame.sent.at(-1)!;
  assert.equal(claim.method, 'requestPrivateClaim');
  frame.receive(paymentError(claim, 'note_unavailable'));
  await assert.rejects(payout, error => error instanceof GottyPrivateClaimUnavailableError && error.requestId === 'payout');
  const lookup = adapter.getPaymentStatus('payout');
  const check = frame.sent.at(-1)!;
  assert.equal(check.method, 'getPaymentStatus');
  assert.equal(check.requestId, 'payout');
  frame.receive(paymentReply(check, included));
  assert.deepEqual(await lookup, included);
  assert.equal(purchase.mock.callCount(), 2);
});

adapterTest('a failed merchant save cannot report a financial denial or acknowledge the private file', async (t, { GottyWalletAdapter, GottyPaymentStatusError }) => {
  const adapter = new GottyWalletAdapter({
    hostOrigin: wallet, getRequestId: () => assert.fail('Delivery cannot reserve a public purchase.'),
    privateP2idSend: { recipientId: recipient, getRequestId: () => assert.fail('Delivery cannot fund a private purchase.') },
  });
  t.after(() => adapter.disconnect());
  const frame = merchantFrame(t);
  const opening = adapter.connect(...scope);
  const hello = frame.sent[0];
  frame.receive(paymentReply(hello, { address: payer.address, network: 'testnet', features: ['privateP2idSend'],
    expectedRecipientId: '0x' + Buffer.from(bech32m.decodeToBytes(recipient).bytes.subarray(1)).toString('hex') }));
  await opening;
  const otherOrder = new GottyPaymentStatusError('unrelated', 'denied');
  const delivery = adapter.receivePrivatePayment!('funded-order', () => { throw otherOrder; });
  const request = frame.sent.at(-1)!;
  assert.equal(request.method, 'getPrivatePaymentFile');
  frame.receive(privateFileReply(request, { state: 'ready', noteId: '0x' + 'ab'.repeat(32), noteBytes: 'AQI=' }));
  await assert.rejects(delivery, (e: unknown) =>
    e instanceof WalletTransactionError && !(e instanceof GottyPaymentStatusError) && e.error === otherOrder);
  assert.deepEqual(frame.sent.map(message => message.method), ['connect', 'getPrivatePaymentFile']);
});

adapterTest('only a supported send from the selected account can reserve an invoice and reach the host', async (t, { GottyWalletAdapter, GottyPaymentStatusError }) => {
  let currentInvoice = 'order:001', reservations = 0;
  const { sent, receive, adapter } = await selectAdapter(t, GottyWalletAdapter, (invoice, signal) => {
    reservations++;
    assert.equal(signal.aborted, false);
    assert.equal(invoice.payload.senderAddress, payer.address);
    assert.ok(Object.isFrozen(invoice) && Object.isFrozen(invoice.payload));
    return currentInvoice;
  });
  const invalidType = bech32m.encode('mtst', bech32m.toWords(Uint8Array.from([0xe7, ...new Uint8Array(15)])));
  for (const payload of [
    { ...send, senderAddress: recipient }, { ...send, senderAddress: payer.address.slice(0, -1) + 'x' },
    { ...send, recipientAddress: recipient.slice(0, -1) + 'x' }, { ...send, faucetId: invalidType },
    { ...send, noteType: 'private' as const }, { ...send, recallBlocks: 4 }, { ...send, amount: 2 ** 53 },
    { ...send, noteBytes: 'unexpected' },
  ]) await assert.rejects(adapter.requestSend(payload), WalletTransactionError);
  for (const type of ['custom', 'consume']) {
    await assert.rejects(adapter.requestTransaction({ type, payload: send } as MidenTransaction), WalletTransactionError);
  }
  assert.equal(reservations, 0);
  assert.deepEqual(sent.map(message => message.method), ['connect']);

  const mutable = { ...send };
  const first = adapter.requestSend(mutable);
  mutable.amount = 99;
  await nextTurn();
  const original = sent.at(-1)!;
  assert.equal(original.method, 'requestPayment');
  assert.equal(original.requestId, currentInvoice);
  assert.deepEqual(original.transaction, { type: 'send', payload: { ...send, senderAddress: payer.address, recallBlocks: undefined } });
  receive(paymentReply(original, { status: 'confirmed' }));
  await assert.rejects(first, error => error instanceof WalletTransactionError && error instanceof GottyPaymentStatusError &&
    error.requestId === currentInvoice && error.status === 'confirmed');
  const lookup = adapter.getPaymentStatus(currentInvoice);
  const check = sent.at(-1)!;
  assert.equal(check.method, 'getPaymentStatus');
  assert.equal(check.requestId, original.requestId);
  receive(paymentReply(check, included));
  assert.deepEqual(await lookup, included);

  for (const invoice of ['order:001', 'order:002']) {
    currentInvoice = invoice;
    const paying = adapter.requestTransaction({ type: 'send', payload: { ...send, senderAddress: payer.address } } as MidenTransaction);
    await nextTurn();
    const request = sent.at(-1)!;
    assert.equal(request.method, 'requestPayment');
    assert.equal(request.requestId, invoice);
    assert.deepEqual(request.transaction, original.transaction);
    const receipt = invoice === 'order:001' ? included : { ...included, txId: '0x' + 'cd'.repeat(32) };
    receive(paymentReply(request, receipt));
    assert.equal(await paying, receipt.txId);
  }
});

adapterTest('host closure during invoice storage cannot spend and a lost reply preserves the original invoice for lookup', async (t, { GottyWalletAdapter, GottyPaymentStatusError }) => {
  const saved = deferred<string>();
  let invoiceSignal: AbortSignal | undefined;
  const { receive, sent, adapter } = await selectAdapter(t, GottyWalletAdapter, (_, signal) => {
    invoiceSignal = signal;
    return saved.promise;
  });
  const saving = adapter.requestSend(send);
  assert.equal(invoiceSignal?.aborted, false);
  receive(paymentDisconnect(sent[0].nonce));
  assert.equal(invoiceSignal?.aborted, true);
  await assert.rejects(saving, WalletTransactionError);
  saved.resolve('stable-order');
  await nextTurn();
  assert.deepEqual(sent.map(message => message.method), ['connect']);
  const reconnect = adapter.connect(...scope);
  const hello = sent.at(-1)!;
  receive(paymentReply(hello, { address: payer.id, network: 'testnet' }));
  await reconnect;
  const paying = adapter.requestSend({ ...send, senderAddress: payer.address });
  await nextTurn();
  const request = sent.at(-1)!;
  assert.equal(request.method, 'requestPayment');
  assert.equal(request.requestId, 'stable-order');
  receive(paymentDisconnect(hello.nonce));
  await assert.rejects(paying, error => error instanceof GottyPaymentStatusError && error.requestId === 'stable-order' && error.status === 'unknown');
  receive(paymentReply(request, included));
  assert.equal(adapter.address, null);
  assert.equal(sent.filter(message => message.method === 'requestPayment').length, 1);
});

adapterTest('a failed or invalid invoice checkpoint cannot send and a subsequent payment preserves the host decision', async (t, { GottyWalletAdapter, GottyPaymentStatusError }) => {
  let invoice = '';
  const { adapter, sent, receive } = await selectAdapter(t, GottyWalletAdapter, () => {
    if (!invoice) throw new Error('Storage quota reached');
    return invoice;
  });
  await assert.rejects(adapter.requestSend(send), /Storage quota reached/);
  invoice = 'not a wire invoice ID';
  await assert.rejects(adapter.requestSend(send), WalletTransactionError);
  assert.deepEqual(sent.map(message => message.method), ['connect']);
  const errors: unknown[] = [];
  adapter.on('error', error => errors.push(error));
  for (const status of ['pending', 'unknown', 'denied', 'expired', 'replaced'] as const) {
    invoice = 'checkout.' + status;
    const request = adapter.requestSend(send);
    await nextTurn();
    receive(paymentReply(sent.at(-1)!, { status }));
    await assert.rejects(request, error => error instanceof GottyPaymentStatusError &&
      error.requestId === invoice && error.status === status && errors.at(-1) === error);
  }
});

adapterTest('a throwing error listener cannot replace the original order or its unresolved status', async (t, { GottyWalletAdapter, GottyPaymentStatusError }) => {
  const { adapter, sent, receive } = await selectAdapter(t, GottyWalletAdapter, () => 'original');
  const reports = captureReports(t);
  const other = new GottyPaymentStatusError('different', 'denied');
  adapter.once('error', () => { throw other; });
  const attempt = adapter.requestSend(send);
  await nextTurn();
  receive(paymentError(sent.at(-1)!, 'unavailable'));
  await assert.rejects(attempt, error => error instanceof GottyPaymentStatusError && error.requestId === 'original' && error.status === 'unknown');
  assert.deepEqual(reports, [other]);
  assert.deepEqual(sent.map(message => message.method), ['connect', 'requestPayment']);
});

adapterTest('listener failures cannot close a new connection or prevent explicit disconnect', async (t, { GottyWalletAdapter }) => {
  const frame = merchantFrame(t);
  const reports = captureReports(t);
  const adapter = new GottyWalletAdapter({ hostOrigin: wallet, getRequestId: () => 'invoice' });
  const opening = new Error('Opening notification'), closing = new Error('Closing notification');
  adapter.once('connect', () => { throw opening; });
  const connection = adapter.connect(...scope);
  frame.receive(paymentReply(frame.sent[0], { address: payer.address, network: 'testnet' }));
  await connection;
  assert.equal(adapter.address, payer.address);
  adapter.once('disconnect', () => { throw closing; });
  await adapter.disconnect();
  assert.equal(adapter.address, null);
  assert.deepEqual(reports, [opening, closing]);
  assert.deepEqual(frame.sent.map(message => message.method), ['connect', 'disconnect']);
});

adapterTest('a queued restore cannot disconnect a newer grant or announce an ordinarily closed grant', async (t, { GottyWalletAdapter }) => {
  const { adapter, sent, receive } = await selectAdapter(t, GottyWalletAdapter, () => assert.fail('Restoring an address must never pay.'));
  const disconnected = t.mock.fn();
  adapter.on('disconnect', disconnected);
  const transition = (type: string) => window.dispatchEvent(Object.assign(new Event(type), { persisted: true }));
  transition('pagehide');
  transition('pageshow');
  const next = adapter.connect(...scope);
  receive(paymentReply(sent.at(-1)!, { address: recipient, network: 'testnet' }));
  await next;
  assert.equal(adapter.address, recipient);
  assert.equal(disconnected.mock.callCount(), 1);
  await adapter.disconnect();
  transition('pagehide');
  transition('pageshow');
  await nextTurn();
  assert.equal(disconnected.mock.callCount(), 2);
  assert.deepEqual(sent.map(message => message.method), ['connect', 'disconnect', 'connect', 'disconnect']);
});

adapterTest('an output wait for a missing invoice, a timeout or a revoked payer cannot reach the payment host', async (t, { GottyWalletAdapter }) => {
  const frame = merchantFrame(t);
  const slow = deferred<undefined>();
  const seen: AbortSignal[] = [];
  const slowHash = '0x' + '34'.repeat(32);
  const adapter = new GottyWalletAdapter({
    hostOrigin: wallet,
    getRequestId: () => { throw new Error('Reading an invoice must never reserve a payment.'); },
    publicPaymentOutput: { findInvoice(txId, address, signal) {
      assert.equal(address, payer.address);
      seen.push(signal);
      return txId === slowHash ? slow.promise : undefined;
    } },
  });
  t.after(() => adapter.disconnect());
  assert.equal(typeof adapter.waitForTransaction, 'function');
  const connecting = adapter.connect(...scope);
  const hello = frame.sent[0];
  frame.receive(paymentReply(hello, { address: payer.address, network: 'testnet', features: ['publicPaymentOutput'] }));
  await connecting;
  const wait = adapter.waitForTransaction!;
  const failure = (txHash: string, reason: string) => (error: unknown) => error instanceof WalletTransactionError &&
    'txHash' in error && error.txHash === txHash && 'reason' in error && error.reason === reason;
  await assert.rejects(wait(included.txId), failure(included.txId, 'unavailable'));
  await assert.rejects(wait(slowHash, 10), failure(slowHash, 'timeout'));
  assert.equal(seen.at(-1)?.aborted, true);
  const stale = wait(slowHash);
  frame.receive(paymentDisconnect(hello.nonce, 2));
  await assert.rejects(stale, failure(slowHash, 'disconnected'));
  assert.equal(seen.at(-1)?.aborted, true);
  slow.resolve(undefined);
  await nextTurn();
  assert.deepEqual(frame.sent.map(message => message.method), ['connect']);
});

adapterTest('a synchronous invoice lookup cannot send a payment output request after its deadline', async (t, { GottyWalletAdapter, GottyPaymentOutputError }) => {
  let now = 100;
  t.mock.method(performance, 'now', () => now);
  const { adapter, sent } = await selectAdapter(t, GottyWalletAdapter, () => 'saved', { findInvoice() {
    now += 20; // Parsing an invoice can occupy the thread past the timeout before a timer gets a turn.
    return { requestId: 'saved', transaction: { type: 'send', payload: send } as MidenTransaction };
  } });
  await assert.rejects(adapter.waitForTransaction!(included.txId, 5), (e: unknown) =>
    e instanceof GottyPaymentOutputError && e.reason === 'timeout' && e.txHash === included.txId);
  assert.deepEqual(sent.map(message => message.method), ['connect']);
});

adapterTest('the hash in a merchant lookup error cannot replace the hash passed to waitForTransaction', async (t, { GottyWalletAdapter, GottyPaymentOutputError }) => {
  const other = new GottyPaymentOutputError('0x' + 'cd'.repeat(32), 'unavailable');
  const { adapter, sent } = await selectAdapter(t, GottyWalletAdapter, () => 'saved', { findInvoice() { throw other; } });
  let emitted: unknown;
  adapter.once('error', error => { emitted = error; });
  await assert.rejects(adapter.waitForTransaction!(included.txId), (error: unknown) =>
    error instanceof GottyPaymentOutputError && error === emitted && error.txHash === included.txId && error.reason === 'unavailable');
  assert.deepEqual(sent.map(message => message.method), ['connect']);
});

adapterTest('a payout reservation sees only its account and terms, and a revoked grant cannot forward its note', async (t, { GottyWalletAdapter }) => {
  const saved = deferred<string>();
  const frame = merchantFrame(t);
  const reservations: { terms: GottyPrivateClaim; signal: AbortSignal }[] = [];
  const adapter = new GottyWalletAdapter({
    hostOrigin: wallet,
    getRequestId: () => assert.fail('A payout cannot reserve an outgoing payment.'),
    privateP2idClaim: { getRequestId(terms, signal) { reservations.push({ terms, signal }); return saved.promise; } },
  });
  t.after(() => adapter.disconnect());
  assert.equal(typeof adapter.requestConsume, 'function');
  const connecting = adapter.connect(...scope);
  const [hello] = frame.sent;
  frame.receive(paymentReply(hello, { address: payer.address, network: 'testnet', features: ['privateP2idClaim'] }));
  await connecting;
  const payout: MidenConsumeTransaction = {
    faucetId: faucet, noteId: '0x' + 'ab'.repeat(32), noteType: 'private', amount: 10, noteBytes: 'AQI=',
  };
  const claiming = adapter.requestConsume!(payout);
  assert.equal(reservations.length, 1);
  const [{ terms, signal }] = reservations;
  assert.deepEqual(terms, { accountId: payer.id, noteId: payout.noteId, faucetId: '0x05374baea7087bd11e1e860eb0b698', amount: 10 });
  frame.receive(paymentDisconnect(hello.nonce, 2));
  assert.equal(signal.aborted, true);
  saved.resolve('payout-order');
  await assert.rejects(claiming, WalletTransactionError);
  await nextTurn();
  assert.deepEqual(frame.sent.map(message => message.method), ['connect']);
});

adapterTest('a failed app reservation cannot report a wallet outcome for another order', async (t, { GottyWalletAdapter, GottyPaymentStatusError, GottyPrivateClaimUnavailableError }) => {
  const causes = [new GottyPrivateClaimUnavailableError('other-payout'), new GottyPaymentStatusError('other-purchase', 'denied')];
  const { adapter, sent } = await selectAdapter(t, GottyWalletAdapter, () => { throw causes.shift(); });
  for (const cause of [...causes]) {
    let reported: unknown;
    adapter.once('error', error => { reported = error; });
    await assert.rejects(adapter.requestSend(send), e => e instanceof WalletTransactionError && e === reported &&
      !('requestId' in e) && e.error === cause);
  }
  assert.deepEqual(sent.map(message => message.method), ['connect']);
});
