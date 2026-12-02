import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { connectPaymentHost } from '../src/dapp/client.ts';
import { paymentReply, readPaymentRequest, type PaymentRequestFrame } from '../src/dapp/protocol.ts';

const merchant = 'https://shop.example', wallet = 'https://wallet.example';
const account = { address: '0x' + '12'.repeat(15), network: 'testnet' } as const;
const transaction = { type: 'send', payload: { senderAddress: account.address, recipientAddress: '0x' + '23'.repeat(15),
  faucetId: '0x' + '34'.repeat(15), noteType: 'public', amount: 10, recallBlocks: undefined } };

function merchantFrame(t: TestContext) {
  const child = new EventTarget();
  const sent: PaymentRequestFrame[] = [];
  const parent = { postMessage(data: unknown, targetOrigin: string) {
    assert.equal(targetOrigin, wallet);
    const request = readPaymentRequest(structuredClone(data));
    assert.ok(request);
    sent.push(request);
  } };
  const old = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: Object.assign(child, {
    parent, origin: merchant, location: new URL(merchant), setTimeout, clearTimeout, setInterval, clearInterval,
  }) });
  t.after(() => { if (old) Object.defineProperty(globalThis, 'window', old); else Reflect.deleteProperty(globalThis, 'window'); });
  return { sent, receive(data: unknown, origin = wallet, source: object = parent) {
    child.dispatchEvent(Object.assign(new Event('message'), { origin, source, data: structuredClone(data) }));
  } };
}

test('only the matching host response can settle an outstanding merchant payment or lookup', async t => {
  const { sent, receive } = merchantFrame(t);
  const connecting = connectPaymentHost({ hostOrigin: wallet, signal: new AbortController().signal });
  const hello = sent[0];
  assert.equal(hello.method, 'connect');
  receive(paymentReply(hello, account));
  const client = await connecting;
  const pay = client.requestPayment('order-27', transaction);
  const status = client.getPaymentStatus('order-27');
  const [send, lookup] = sent.slice(1);
  assert.equal(send.method, 'requestPayment');
  assert.deepEqual(send.transaction, transaction);
  const denied = paymentReply(send, { status: 'denied' });
  receive(denied, 'https://other.example');
  receive(denied, wallet, {});
  receive({ ...denied, nonce: crypto.randomUUID() });
  receive({ ...denied, messageId: crypto.randomUUID() });
  receive({ ...denied, requestId: 'another-order' });
  receive({ ...denied, method: 'getPaymentStatus' });
  receive({ ...denied, result: { status: 'denied', operation: { proposalId: 'private' } } });

  const included = { status: 'included', txId: '0x' + 'ab'.repeat(32), block: 47 } as const;
  receive(paymentReply(lookup, { status: 'pending' }));
  receive(paymentReply(send, included));
  assert.deepEqual(await Promise.all([pay, status]), [included, { status: 'pending' }]);

  const last = client.getPaymentStatus('order-27');
  const disconnected = assert.rejects(last, { code: 'disconnected' });
  receive({ ...hello, type: 'event', method: 'disconnect', messageId: crypto.randomUUID() });
  await disconnected;
  client.close();
  await assert.rejects(client.getPaymentStatus('order-27'), { code: 'disconnected' });
  assert.equal(sent.length, 4);
});

test('a late host grant can answer the original handshake and a lost payment response causes no second payment', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const { sent, receive } = merchantFrame(t);
  const lifetime = new AbortController();
  const options = { hostOrigin: wallet, signal: lifetime.signal };
  const first = assert.rejects(connectPaymentHost(options), { code: 'unavailable' });
  const old = sent[0];
  t.mock.timers.tick(8_000);
  await first;
  assert.equal(sent.at(-1)?.method, 'disconnect');
  const again = connectPaymentHost(options);
  const active = sent.at(-1)!;
  assert.notEqual(active.nonce, old.nonce);
  t.mock.timers.tick(500);
  assert.deepEqual(sent.at(-1), active);
  receive(paymentReply(old, account));
  receive(paymentReply(active, account));
  const client = await again;
  const payment = client.requestPayment('retry-order', transaction);
  t.mock.timers.tick(60_000);
  assert.deepEqual(await payment, { status: 'unknown' });
  assert.equal(sent.filter(frame => frame.method === 'requestPayment').length, 1);
  const reading = assert.rejects(client.getPaymentStatus('retry-order'), { name: 'AbortError' });
  lifetime.abort();
  await reading;
  assert.equal(sent.at(-1)?.method, 'disconnect');
  client.close();
  const count = sent.length;
  t.mock.timers.tick(60_000);
  assert.equal(sent.length, count);
});

test('host replies exclude private fields and remain safe if the original result changes before posting', () => {
  const request: PaymentRequestFrame = { protocol: 'gotty:payment', version: 1, type: 'request', method: 'getPaymentStatus',
    nonce: crypto.randomUUID(), messageId: crypto.randomUUID(), requestId: 'order-27' };
  const tracked = { status: 'pending' as const, operation: { nonce: 2 } };
  assert.throws(() => paymentReply(request, tracked), { code: 'invalid_request' });
  const status = { status: 'pending' as const };
  const reply = paymentReply(request, status);
  Object.assign(status, { operation: tracked.operation });
  assert.equal(reply.type, 'result');
  assert.deepEqual(reply.result, { status: 'pending' });
});
