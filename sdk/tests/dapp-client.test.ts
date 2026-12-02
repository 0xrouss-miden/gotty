import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { connectPaymentHost } from '../src/dapp/client.ts';
import { paymentDisconnect, paymentError, paymentReply, readPaymentRequest, readPaymentResponse, type PaymentRequestFrame } from '../src/dapp/protocol.ts';

const merchant = 'https://shop.example', wallet = 'https://wallet.example';
const account = { address: '0x' + '12'.repeat(15), network: 'testnet' } as const;
const transaction = { type: 'send', payload: { senderAddress: account.address, recipientAddress: '0x' + '23'.repeat(15),
  faucetId: '0x' + '34'.repeat(15), noteType: 'public', amount: 10, recallBlocks: undefined } };
const offer = { type: 'consume', payload: { faucetId: transaction.payload.faucetId, noteId: '0x' + 'cd'.repeat(32),
  noteType: 'private', amount: 10, noteBytes: btoa('private test offer') } };

function merchantFrame(t: TestContext) {
  const child = new EventTarget();
  const sent: PaymentRequestFrame[] = [];
  const posted: unknown[] = [];
  const parent = { postMessage(data: unknown, targetOrigin: string) {
    assert.equal(targetOrigin, wallet);
    const received = structuredClone(data);
    posted.push(received);
    const request = readPaymentRequest(received);
    assert.ok(request);
    sent.push(request);
  } };
  const old = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: Object.assign(child, {
    parent, origin: merchant, location: new URL(merchant), setTimeout, clearTimeout, setInterval, clearInterval,
  }) });
  t.after(() => { if (old) Object.defineProperty(globalThis, 'window', old); else Reflect.deleteProperty(globalThis, 'window'); });
  return { sent, posted, receive(data: unknown, origin = wallet, source: object = parent, trusted = true) {
    const event = Object.assign(new Event('message'), { origin, source, data: structuredClone(data) });
    child.dispatchEvent(Object.defineProperty(event, 'isTrusted', { value: trusted }));
  } };
}

test('the public payment method keeps a private offer and undeclared fields out of host messages', async t => {
  const { sent, posted, receive } = merchantFrame(t);
  const connecting = connectPaymentHost({ hostOrigin: wallet, signal: new AbortController().signal });
  receive(paymentReply(sent[0], account));
  const client = await connecting;
  try {
    for (const invalid of [offer, { ...transaction, payload: { ...transaction.payload, noteBytes: offer.payload.noteBytes } }]) {
      const result = assert.rejects(client.requestPayment('order-27', invalid), { code: 'invalid_request' });
      const last = sent.at(-1)!;
      if (last.method === 'requestPayment') receive(paymentError(last, 'invalid_request'));
      await result;
    }
    assert.deepEqual(posted, [sent[0]]);
  } finally { client.close(); }
});

test('only the granted v2 session can send the offer and receive its result', async t => {
  const lifetime = new AbortController();
  t.after(() => lifetime.abort());
  const { sent, posted, receive } = merchantFrame(t);
  const connecting = connectPaymentHost({ hostOrigin: wallet, signal: lifetime.signal, requiredFeatures: ['privateSwapFill'] });
  const hello = sent[0];
  assert.equal(hello.version, 2);
  assert.equal(hello.method, 'connect');
  assert.deepEqual(hello.requiredFeatures, ['privateSwapFill']);
  assert.deepEqual(Object.keys(hello).sort(), ['protocol', 'version', 'nonce', 'messageId', 'type', 'method', 'requiredFeatures'].sort());
  const grant = paymentReply(hello, { ...account, features: ['privateSwapFill'] });
  assert.throws(() => paymentReply(hello, account), { code: 'invalid_request' });
  let payloadReads = 0;
  const fill = connecting.then(client => client.requestSwapFill('order-27', { type: 'consume', get payload() {
    return payloadReads++ === 0 ? offer.payload : { ...offer.payload, noteBytes: btoa('another offer') };
  } }));
  receive({ ...grant, version: 1, result: account });
  receive({ ...grant, result: account });
  receive({ ...grant, result: { ...account, features: [] } });
  receive({ ...grant, result: { ...account, features: ['privateSwapFill', 'unrequested'] } });
  receive({ ...grant, nonce: crypto.randomUUID() });
  receive({ ...grant, messageId: crypto.randomUUID() });
  receive(grant, 'https://other.example');
  receive(grant, wallet, {});
  receive(grant, wallet, undefined, false);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(posted, [hello]);

  receive(grant);
  const client = await connecting;
  assert.deepEqual(client.features, ['privateSwapFill']);
  await assert.rejects(client.requestSwapFill('order-27', transaction), { code: 'invalid_request' });
  await assert.rejects(client.requestPayment('order-27', offer), { code: 'invalid_request' });
  const [, request] = sent;
  assert.equal(request.method, 'requestSwapFill');
  assert.equal(request.version, 2);
  assert.deepEqual(request.transaction, offer);
  const included = { status: 'included', txId: '0x' + 'ab'.repeat(32), block: 47 } as const;
  const reply = paymentReply(request, included);
  receive({ ...reply, version: 1, method: 'requestPayment', result: { status: 'denied' } });
  receive({ ...reply, result: { ...included, noteBytes: offer.payload.noteBytes } });
  receive(paymentDisconnect(hello.nonce));
  receive(reply);
  assert.deepEqual(await fill, included);

  const payment = client.requestPayment('other-order', transaction);
  const lookup = client.getPaymentStatus('order-27');
  const [send, check] = sent.slice(-2);
  assert.equal(send.method, 'requestPayment');
  assert.equal(check.method, 'getPaymentStatus');
  assert.equal(send.version, 2);
  assert.equal(check.version, 2);
  receive(paymentReply(send, { status: 'pending' }));
  receive(paymentReply(check, included));
  assert.deepEqual(await Promise.all([payment, lookup]), [{ status: 'pending' }, included]);
  receive(paymentDisconnect(hello.nonce, 2));
  await assert.rejects(client.requestSwapFill('order-27', offer), { code: 'disconnected' });
  assert.equal(posted.length, 4);
});

test('a refused feature or a silent v1 host leaves only negotiation messages on the wire', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const { sent, posted, receive } = merchantFrame(t);
  const options = { hostOrigin: wallet, signal: new AbortController().signal, requiredFeatures: ['privateSwapFill'] as const };
  const refused = assert.rejects(connectPaymentHost(options), { code: 'unsupported_feature' });
  receive(paymentError(sent[0], 'unsupported_feature'));
  await refused;
  const silent = assert.rejects(connectPaymentHost(options), { code: 'unavailable' });
  t.mock.timers.tick(8_000);
  await silent;
  assert.ok(posted.length > 2);
  assert.ok(sent.every(message => message.version === 2 && ['connect', 'disconnect'].includes(message.method)));
  assert.doesNotMatch(JSON.stringify(posted), /requestId|noteId|noteBytes|transaction/);
});

test('a refund file waits for a claim-only grant and note availability is scoped to its exact claim', async t => {
  const lifetime = new AbortController();
  t.after(() => lifetime.abort());
  const { sent, posted, receive } = merchantFrame(t);
  const connecting = connectPaymentHost({ hostOrigin: wallet, signal: lifetime.signal, requiredFeatures: ['privateP2idClaim'] });
  const hello = sent[0];
  assert.equal(hello.method, 'connect');
  const approved = paymentReply(hello, { ...account, features: ['privateP2idClaim'] });
  const claim = connecting.then(client => client.requestPrivateClaim('refund-1', offer));
  for (const features of [['privateSwapFill'], ['privateSwapFill', 'privateP2idClaim'], ['privateP2idClaim', 'privateP2idClaim']]) {
    receive({ ...approved, result: { ...account, features } });
  }
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(posted, [hello]);
  assert.doesNotMatch(JSON.stringify(hello), /refund-1|noteId|noteBytes|transaction/);
  receive(approved);
  const client = await connecting;
  assert.equal('requestSwapFill' in client, false);
  assert.deepEqual(client.features, ['privateP2idClaim']);
  const request = sent.at(-1)!;
  assert.equal(request.method, 'requestPrivateClaim');
  assert.deepEqual(request.transaction, offer);
  const lookup = client.getPaymentStatus('refund-1');
  const read = sent.at(-1)!;
  assert.throws(() => paymentError(read, 'note_unavailable'), { code: 'invalid_request' });
  const unavailable = paymentError(request, 'note_unavailable');
  assert.equal(readPaymentResponse({ ...unavailable, method: 'requestSwapFill' }), undefined);
  assert.equal(readPaymentResponse({ ...unavailable, method: 'getPaymentStatus', messageId: read.messageId }), undefined);
  assert.equal(readPaymentResponse({ ...unavailable, version: 1 }), undefined);
  const rejected = assert.rejects(claim, { code: 'note_unavailable' });
  receive(unavailable);
  receive(paymentReply(read, { status: 'unknown' }));
  await rejected;
  assert.deepEqual(await lookup, { status: 'unknown' });
  assert.equal(sent.filter(message => message.method === 'requestPrivateClaim').length, 1);
});

test('a checkout can request both private methods in either order and receives precisely that set', async t => {
  const { sent, posted, receive } = merchantFrame(t);
  const options = { hostOrigin: wallet, signal: new AbortController().signal };
  for (const requiredFeatures of [[], ['privateSwapFill', 'privateSwapFill'], ['unknown'],
    ['privateP2idClaim', 'privateSwapFill', 'unknown'], Object.assign(['privateP2idClaim'], { extra: 'private' })]) {
    // @ts-expect-error Untyped callers can supply feature lists outside the supported tuples.
    await assert.rejects(connectPaymentHost({ ...options, requiredFeatures }), { code: 'invalid_request' });
  }
  assert.deepEqual(posted, []);
  for (const requiredFeatures of [['privateSwapFill', 'privateP2idClaim'], ['privateP2idClaim', 'privateSwapFill']] as const) {
    const connecting = connectPaymentHost({ ...options, requiredFeatures });
    const hello = sent.at(-1)!;
    assert.equal(hello.method, 'connect');
    assert.equal(hello.version, 2);
    assert.deepEqual(hello.requiredFeatures, ['privateSwapFill', 'privateP2idClaim']);
    const grant = paymentReply(hello, { ...account, features: requiredFeatures });
    assert.throws(() => paymentReply(hello, { ...account, features: ['privateSwapFill'] }), { code: 'invalid_request' });
    receive({ ...grant, result: { ...account, features: ['privateP2idClaim'] } });
    receive({ ...grant, result: { ...account, features: ['privateP2idClaim', 'privateSwapFill'] } });
    const client = await connecting;
    assert.deepEqual(client.features, ['privateSwapFill', 'privateP2idClaim']);
    assert.ok(Object.isFrozen(client.features));
    const fill = client.requestSwapFill('offer-2', offer);
    const claim = client.requestPrivateClaim('refund-2', offer);
    const [order, refund] = sent.slice(-2);
    assert.equal(order.method, 'requestSwapFill');
    assert.equal(refund.method, 'requestPrivateClaim');
    receive(paymentReply(order, { status: 'denied' }));
    receive(paymentReply(refund, { status: 'pending' }));
    assert.deepEqual(await Promise.all([fill, claim]), [{ status: 'denied' }, { status: 'pending' }]);
    client.close();
  }
});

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
