import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { connectPaymentHost as source } from '../src/dapp/client.ts';
import { connectPaymentHost as packaged } from '@gotty/miden/dapp';
import { paymentDisconnect, paymentError, paymentReply, privateAckReply, privateFileReply, readPaymentRequest, readPaymentResponse, type PaymentRequestFrame } from '../src/dapp/protocol.ts';
import { entryContracts } from './helpers/entry-contracts.ts';
import { merchantFrame, deferred, wallet } from './helpers/payment-frame.ts';

const clientTest = entryContracts(source, packaged);
const account = { address: '0x' + '12'.repeat(15), network: 'testnet' } as const;
const transaction = { type: 'send', payload: { senderAddress: account.address, recipientAddress: '0x' + '23'.repeat(15),
  faucetId: '0x' + '34'.repeat(15), noteType: 'public', amount: 10, recallBlocks: undefined } };
const offer = { type: 'consume', payload: { faucetId: transaction.payload.faucetId, noteId: '0x' + 'cd'.repeat(32),
  noteType: 'private', amount: 10, noteBytes: btoa('private test offer') } };

clientTest('the public payment method keeps a private offer and undeclared fields out of host messages', async (t, connectPaymentHost) => {
  const { sent, posted, receive } = merchantFrame(t);
  const connecting = connectPaymentHost({ hostOrigin: wallet, signal: new AbortController().signal });
  receive(paymentReply(sent[0], account));
  const client = await connecting;
  assert.equal('getPublicPaymentOutput' in client, false);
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

clientTest('only the granted v2 session can send the offer and receive its result', async (t, connectPaymentHost) => {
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
  const revoked = t.mock.fn();
  client.signal.addEventListener('abort', revoked);
  receive(paymentDisconnect(crypto.randomUUID(), 2));
  assert.equal(revoked.mock.callCount(), 0);
  receive(paymentDisconnect(hello.nonce, 2));
  assert.equal(revoked.mock.callCount(), 1);
  assert.equal(client.signal.reason.code, 'disconnected');
  assert.equal(lifetime.signal.aborted, false);
  client.close();
  assert.equal(revoked.mock.callCount(), 1);
  await assert.rejects(client.requestSwapFill('order-27', offer), { code: 'disconnected' });
  assert.equal(posted.length, 4);
});

clientTest('a refused feature or a silent v1 host leaves only negotiation messages on the wire', async (t, connectPaymentHost) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const { sent, posted, receive } = merchantFrame(t);
  for (const requiredFeatures of [['privateSwapFill'], ['publicPaymentOutput'], ['fungibleAssets']] as const) {
    const options = { hostOrigin: wallet, signal: new AbortController().signal, requiredFeatures };
    const refused = assert.rejects(connectPaymentHost(options), { code: 'unsupported_feature' });
    receive(paymentError(sent.at(-1)!, 'unsupported_feature'));
    await refused;
    const silent = assert.rejects(connectPaymentHost(options), { code: 'unavailable' });
    t.mock.timers.tick(8_000);
    await silent;
  }
  assert.ok(posted.length > 2);
  assert.ok(sent.every(message => message.version === 2 && ['connect', 'disconnect'].includes(message.method)));
  assert.doesNotMatch(JSON.stringify(posted), /requestId|noteId|noteBytes|transaction/);
});

clientTest('a refund file waits for a claim-only grant and note availability is scoped to its exact claim', async (t, connectPaymentHost) => {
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

clientTest('a checkout can request both private methods in either order and receives precisely that set', async (t, connectPaymentHost) => {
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
    assert.equal('getPublicPaymentOutput' in client, false);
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

clientTest('only the matching host response can settle an outstanding merchant payment or lookup', async (t, connectPaymentHost) => {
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

clientTest('a late host grant can answer the original handshake and a lost payment response causes no second payment', async (t, connectPaymentHost) => {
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
  assert.equal(client.signal.reason, lifetime.signal.reason);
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

const privateSend = { ...transaction, payload: { ...transaction.payload, noteType: 'private' } };
const original = { state: 'ready' as const, noteId: offer.payload.noteId, noteBytes: btoa('merchant original') };
async function grantSend(t: TestContext, connectPaymentHost: typeof source) {
  const lifetime = new AbortController();
  t.after(() => lifetime.abort());
  const frame = merchantFrame(t);
  const connected = connectPaymentHost({ hostOrigin: wallet, signal: lifetime.signal, requiredFeatures: ['privateP2idSend'] });
  const hello = frame.sent[0];
  frame.receive(paymentReply(hello, { ...account, features: ['privateP2idSend'] }));
  return { ...frame, client: await connected };
}

clientTest('a merchant receives the original only on its delivery call and acknowledges the durable bytes', async (t, connectPaymentHost) => {
  const { sent, receive, client } = await grantSend(t, connectPaymentHost);
  assert.equal('requestSwapFill' in client, false);
  assert.equal('requestPrivateClaim' in client, false);
  assert.doesNotMatch(JSON.stringify(sent[0]), /order|noteId|noteBytes|transaction/);
  await assert.rejects(client.requestPrivatePayment('purchase', transaction), { code: 'invalid_request' });
  await assert.rejects(client.requestPayment('purchase', privateSend), { code: 'invalid_request' });
  const purchase = client.requestPrivatePayment('purchase', privateSend);
  const request = sent.at(-1)!;
  assert.equal(request.method, 'requestPrivatePayment');
  assert.deepEqual(request.transaction, privateSend);
  receive(paymentReply(request, { status: 'pending' }));
  assert.deepEqual(await purchase, { status: 'pending' });
  const status = client.getPaymentStatus('purchase');
  const statusCall = sent.at(-1)!;
  assert.throws(() => privateFileReply(statusCall, original), { code: 'invalid_request' });
  receive({ ...paymentReply(statusCall, { status: 'confirmed' }), result: original });
  receive(paymentReply(statusCall, { status: 'confirmed' }));
  assert.deepEqual(await status, { status: 'confirmed' });

  const waiting = client.receivePrivatePayment('purchase', () => assert.fail('An unfunded payment has no file.'));
  receive(privateFileReply(sent.at(-1)!, { state: 'awaiting-funding' }));
  assert.deepEqual(await waiting, { state: 'awaiting-funding' });
  const saving = deferred<void>(), saved = deferred<void>();
  const delivery = client.receivePrivatePayment('purchase', async ({ noteId, bytes }, signal) => {
    assert.equal(noteId, original.noteId);
    assert.equal(new TextDecoder().decode(bytes), 'merchant original');
    assert.equal(signal.aborted, false);
    bytes.fill(0);
    saving.resolve();
    await saved.promise;
  });
  const get = sent.at(-1)!;
  assert.equal(get.method, 'getPrivatePaymentFile');
  const file = privateFileReply(get, original);
  for (const other of [{ ...file, requestId: 'other' }, { ...file, messageId: crypto.randomUUID() }, { ...file, nonce: crypto.randomUUID() }]) receive(other);
  receive(file, 'https://other.example');
  receive(file, wallet, {});
  receive(file, wallet, undefined, false);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(sent.at(-1), get);
  receive(file);
  await saving.promise;
  assert.equal(sent.at(-1), get);
  saved.resolve();
  await new Promise(resolve => setImmediate(resolve));
  const ack = sent.at(-1)!;
  assert.equal(ack.method, 'ackPrivatePaymentFile');
  assert.equal(ack.requestId, 'purchase');
  assert.equal(ack.noteId, original.noteId);
  assert.equal(ack.digest, createHash('sha256').update('merchant original').digest('hex'));
  assert.doesNotMatch(JSON.stringify(ack), /noteBytes|transaction/);
  receive(privateAckReply(ack, { state: 'acknowledged' }));
  assert.deepEqual(await delivery, { state: 'acknowledged' });
});

clientTest('a failed save or a closed grant cannot acknowledge a delivered note', async (t, connectPaymentHost) => {
  const { sent, receive, client } = await grantSend(t, connectPaymentHost);
  const failure = new Error('Storage quota reached');
  const failed = assert.rejects(client.receivePrivatePayment('order', () => { throw failure; }), err => err === failure);
  receive(privateFileReply(sent.at(-1)!, original));
  await failed;
  const saving = deferred<AbortSignal>(), release = deferred<void>();
  const interrupted = assert.rejects(client.receivePrivatePayment('order', (_, signal) => {
    saving.resolve(signal);
    return release.promise;
  }), { code: 'disconnected' });
  const file = sent.at(-1)!;
  receive(privateFileReply(file, original));
  const signal = await saving.promise;
  receive(paymentDisconnect(file.nonce, 2));
  await interrupted;
  assert.equal(signal.aborted, true);
  release.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(sent.map(message => message.method), ['connect', 'getPrivatePaymentFile', 'getPrivatePaymentFile']);
});

clientTest('a lost payment, file, or ACK response preserves its own uncertainty without automatic retry', async (t, connectPaymentHost) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const { sent, receive, client } = await grantSend(t, connectPaymentHost);
  const payment = client.requestPrivatePayment('order', privateSend);
  t.mock.timers.tick(60_000);
  assert.deepEqual(await payment, { status: 'unknown' });
  const absent = client.receivePrivatePayment('order', () => assert.fail('A timed-out read has no file.'));
  const firstGet = sent.at(-1)!;
  t.mock.timers.tick(60_000);
  assert.deepEqual(await absent, { state: 'unavailable' });
  receive(privateFileReply(firstGet, original));
  const saved = deferred<void>();
  const last = client.receivePrivatePayment('order', () => saved.resolve());
  receive(privateFileReply(sent.at(-1)!, original));
  await saved.promise;
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(60_000);
  assert.deepEqual(await last, { state: 'unavailable' });
  assert.deepEqual(sent.map(message => message.method), ['connect', 'requestPrivatePayment', 'getPrivatePaymentFile', 'getPrivatePaymentFile', 'ackPrivatePaymentFile']);
});

clientTest('private send combines with existing grants only when the host returns the complete set', async (t, connectPaymentHost) => {
  const { sent, receive } = merchantFrame(t);
  const signal = new AbortController().signal;
  for (const requested of [['privateP2idSend', 'privateSwapFill'], ['privateP2idSend', 'privateP2idClaim'],
    ['privateP2idSend', 'privateP2idClaim', 'privateSwapFill']] as const) {
    const connected = connectPaymentHost({ hostOrigin: wallet, signal, requiredFeatures: requested });
    const hello = sent.at(-1)!;
    const reply = paymentReply(hello, { ...account, features: requested });
    for (const features of [['privateP2idClaim'], ['privateP2idSend', 'privateP2idSend']]) {
      receive({ ...reply, result: { ...account, features } });
    }
    receive(reply);
    const client = await connected;
    assert.equal('requestPrivatePayment' in client, true);
    assert.equal('receivePrivatePayment' in client, true);
    assert.equal('requestSwapFill' in client, requested.some(f => f === 'privateSwapFill'));
    assert.equal('requestPrivateClaim' in client, requested.some(f => f === 'privateP2idClaim'));
    client.close();
  }
});

clientTest('a pinned private send requires the same recipient in the first authenticated reply', async (t, connectPaymentHost) => {
  const { sent, receive } = merchantFrame(t);
  const recipient = '0x1f54dec1b1066fc120cf25e9d6731a';
  const address = 'mtst1aq04fhkpkyrxlsfqeuj7n4nnrg7fhlmu';
  const features = ['privateP2idSend'] as const;
  const signal = new AbortController().signal;
  for (const [input, echo] of [[address, undefined], [address, account.address], [address, recipient.toUpperCase()], [address, recipient], [recipient.toUpperCase(), recipient]] as const) {
    const opening = connectPaymentHost({ hostOrigin: wallet, signal, requiredFeatures: features, expectedRecipientId: input });
    const hello = sent.at(-1)!;
    receive({ protocol: hello.protocol, version: 2, nonce: hello.nonce, messageId: hello.messageId,
      type: 'result', method: 'connect', result: { ...account, features, ...(echo !== undefined && { expectedRecipientId: echo }) } });
    if (echo !== recipient) await assert.rejects(opening, { code: 'unsupported_feature' });
    else {
      const client = await opening;
      assert.equal(client.expectedRecipientId, recipient);
      client.close();
    }
    assert.equal(hello.method === 'connect' && hello.version === 2 && hello.expectedRecipientId, recipient);
  }
  assert.ok(sent.every(frame => frame.method === 'connect' || frame.method === 'disconnect'));
  const count = sent.length;
  const invalidFeature = { hostOrigin: wallet, signal, requiredFeatures: ['privateP2idClaim'] as const, expectedRecipientId: recipient };
  await assert.rejects(connectPaymentHost(invalidFeature as never), { code: 'invalid_request' });
  await assert.rejects(connectPaymentHost({ hostOrigin: wallet, signal, requiredFeatures: features, expectedRecipientId: 'mtst1bad' }), { code: 'invalid_request' });
  assert.equal(sent.length, count);
});

test('a recipient is a canonical private-send grant field in v2 requests and replies', () => {
  const grant = { protocol: 'gotty:payment', version: 2, method: 'connect', nonce: crypto.randomUUID(), messageId: crypto.randomUUID() };
  const features = ['publicPaymentOutput', 'privateP2idSend'];
  const pin = '0x1f54dec1b1066fc120cf25e9d6731a';
  for (const [version, requested, expectedRecipientId, accepted] of [
    [2, features, pin, true], [2, ['privateP2idClaim'], pin, false], [1, features, pin, false],
    [2, features, pin.toUpperCase(), false], [2, features, undefined, false],
  ] as const) {
    assert.equal(!!readPaymentRequest({ ...grant, version, type: 'request', requiredFeatures: requested, expectedRecipientId }), accepted);
    assert.equal(!!readPaymentResponse({ ...grant, version, type: 'result', result: { ...account, features: requested, expectedRecipientId } }), accepted);
  }
});

test('private file and ACK envelopes enforce canonical encoding, limited size, and a dedicated v2 method', () => {
  const get: PaymentRequestFrame = { protocol: 'gotty:payment', version: 2, type: 'request', method: 'getPrivatePaymentFile',
    nonce: crypto.randomUUID(), messageId: crypto.randomUUID(), requestId: 'delivery' };
  const ack = { ...get, method: 'ackPrivatePaymentFile' as const, noteId: original.noteId, digest: 'ad'.repeat(32) };
  assert.deepEqual(readPaymentRequest(ack), ack);
  for (const invalid of [{ ...get, version: 1 }, { ...ack, version: 1 }, { ...get, noteId: original.noteId },
    { ...ack, digest: ack.digest.toUpperCase() }, { ...ack, noteBytes: original.noteBytes }, { ...ack, noteId: 'other' }]) {
    assert.equal(readPaymentRequest(invalid), undefined);
  }
  const reply = privateFileReply(get, { ...original, noteBytes: Buffer.alloc(65536).toString('base64') });
  assert.ok(readPaymentResponse(reply));
  const extraByte = Buffer.alloc(65537).toString('base64');
  for (const invalid of [{ ...original, noteBytes: extraByte }, { ...original, noteBytes: 'Zh==' }, { ...original, noteBytes: '' },
    { ...original, txId: 'private' }, { state: 'awaiting-funding', noteBytes: original.noteBytes }]) {
    assert.equal(readPaymentResponse({ ...reply, result: invalid }), undefined);
    assert.throws(() => privateFileReply(get, invalid as typeof original), { code: 'invalid_request' });
  }
  for (const method of ['getPaymentStatus', 'requestPrivatePayment', 'ackPrivatePaymentFile']) {
    assert.equal(readPaymentResponse({ ...reply, method }), undefined);
  }
  assert.equal(readPaymentResponse({ ...reply, version: 1 }), undefined);
  assert.throws(() => paymentReply(get, { status: 'confirmed' }), { code: 'invalid_request' });
});

clientTest('only an exact output grant returns one bounded public Note for the named invoice and transaction', async (t, connectPaymentHost) => {
  const life = new AbortController();
  t.after(() => life.abort());
  const { sent, receive } = merchantFrame(t);
  const grant = connectPaymentHost({ hostOrigin: wallet, signal: life.signal, requiredFeatures: ['publicPaymentOutput', 'privateP2idClaim'] });
  const hello = sent[0];
  const features = ['privateP2idClaim', 'publicPaymentOutput'] as const;
  const approved = paymentReply(hello, { ...account, features });
  for (const bad of [[], ['publicPaymentOutput'], [...features, 'privateSwapFill'], ['publicPaymentOutput', 'publicPaymentOutput']]) {
    receive({ ...approved, result: { ...account, features: bad } });
  }
  receive({ ...approved, version: 1, result: account });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(sent, [hello]);
  receive(approved);
  const client = await grant;
  const returned: typeof features = client.features;
  assert.deepEqual(returned, features);
  const txId = '0x' + 'ab'.repeat(32), noteId = '0x' + 'cd'.repeat(32);
  await assert.rejects(client.getPublicPaymentOutput('invoice:1', txId, offer), { code: 'invalid_request' });
  assert.equal(sent.length, 1);
  const read = client.getPublicPaymentOutput('invoice:1', txId.toUpperCase(), transaction);
  const request = sent.at(-1)!;
  assert.equal(request.method, 'getPublicPaymentOutput');
  assert.equal(request.txId, txId);
  assert.deepEqual(request.transaction, transaction);
  const result = { txId, noteId, block: 36, noteBytes: 'AAEC' };
  const reply = { ...request, type: 'result', result };
  Reflect.deleteProperty(reply, 'txId');
  Reflect.deleteProperty(reply, 'transaction');
  let done = false;
  void read.then(() => { done = true; });
  receive({ ...reply, result: { ...result, txId: noteId } });
  receive({ ...reply, messageId: crypto.randomUUID() });
  receive({ ...reply, requestId: 'invoice:2' });
  receive(reply, 'https://other.example');
  for (const invalid of [{ ...result, block: -1 }, { ...result, noteBytes: 'AR==' },
    { ...result, noteBytes: btoa('x'.repeat(65537)) }, { ...result, operation: {} }, { status: 'confirmed' }]) {
    assert.equal(readPaymentResponse({ ...reply, result: invalid }), undefined);
  }
  assert.equal(readPaymentResponse({ ...reply, method: 'getPaymentStatus' }), undefined);
  assert.equal(readPaymentResponse({ ...reply, version: 1 }), undefined);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(done, false);
  receive(reply);
  assert.deepEqual(await read, { txId, noteId, block: 36, bytes: Uint8Array.of(0, 1, 2) });
});

clientTest('abort and deadline cancel only their pending output lookup, preserving other reads and the connection', async (t, connectPaymentHost) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const life = new AbortController();
  t.after(() => life.abort());
  const { sent, receive } = merchantFrame(t);
  const grant = connectPaymentHost({ hostOrigin: wallet, signal: life.signal, requiredFeatures: ['publicPaymentOutput'] });
  receive(paymentReply(sent[0], { ...account, features: ['publicPaymentOutput'] }));
  const client = await grant;
  const txId = '0x' + 'ab'.repeat(32), stop = new AbortController();
  await assert.rejects(client.getPublicPaymentOutput('void', txId, transaction, AbortSignal.abort()), { name: 'AbortError' });
  const aborted = assert.rejects(client.getPublicPaymentOutput('one', txId, transaction, stop.signal), { name: 'AbortError' });
  const original = sent.at(-1)!;
  const other = client.getPaymentStatus('one');
  const statusRequest = sent.at(-1)!;
  stop.abort();
  const cancel = sent.at(-1)!;
  assert.equal(cancel.method, 'cancelPublicPaymentOutput');
  assert.equal(cancel.messageId, original.messageId);
  assert.equal(cancel.requestId, 'one');
  assert.equal(cancel.txId, txId);
  assert.equal('transaction' in cancel, false);
  // A stale error cannot close a different read or revoke the grant after cancellation.
  receive(paymentError(original, 'disconnected'));
  receive(paymentReply(statusRequest, { status: 'pending' }));
  assert.deepEqual(await other, { status: 'pending' });
  await aborted;
  const expired = assert.rejects(client.getPublicPaymentOutput('two', txId, transaction), { code: 'unavailable' });
  t.mock.timers.tick(60_000);
  await expired;
  assert.equal(client.signal.aborted, false);
  assert.deepEqual(sent.map(message => message.method), ['connect', 'getPublicPaymentOutput', 'getPaymentStatus',
    'cancelPublicPaymentOutput', 'getPublicPaymentOutput', 'cancelPublicPaymentOutput']);
});

clientTest('a late timer cannot send an expired output request or settle a response after its monotonic deadline', async (t, connectPaymentHost) => {
  let clock = 0;
  t.mock.method(performance, 'now', () => clock);
  const life = new AbortController();
  t.after(() => life.abort());
  const { sent, receive } = merchantFrame(t);
  const connecting = connectPaymentHost({ hostOrigin: wallet, signal: life.signal, requiredFeatures: ['publicPaymentOutput'] });
  receive(paymentReply(sent[0], { ...account, features: ['publicPaymentOutput'] }));
  const client = await connecting;
  const txId = '0x' + 'ab'.repeat(32);
  const lateTerms = { type: 'send', get payload() { clock += 60_001; return transaction.payload; } };
  const draft = client.getPublicPaymentOutput('slow-copy', txId, lateTerms);
  // A buggy client sends this read. Let it finish so the negative control never waits for a real timer.
  const posted = sent.at(-1)!;
  if (posted.method === 'getPublicPaymentOutput') receive(paymentError(posted, 'unavailable'));
  await assert.rejects(draft, { code: 'unavailable' });
  assert.deepEqual(sent.map(message => message.method), ['connect']);

  const read = client.getPublicPaymentOutput('late-reply', txId, transaction);
  const request = sent.at(-1)!;
  assert.equal(request.method, 'getPublicPaymentOutput');
  clock += 60_000;
  receive({ protocol: request.protocol, version: 2, nonce: request.nonce, messageId: request.messageId, type: 'result',
    method: request.method, requestId: request.requestId, result: { txId, block: 33, noteId: txId, noteBytes: 'AAEC' } });
  await assert.rejects(read, { code: 'unavailable' });
  assert.deepEqual(sent.map(message => message.method), ['connect', 'getPublicPaymentOutput', 'cancelPublicPaymentOutput']);
  assert.equal(client.signal.aborted, false);
});

clientTest('a fungible read uses its requesting document’s port and validates the whole portfolio', async (t, connectPaymentHost) => {
  const life = new AbortController();
  t.after(() => life.abort());
  const { sent, receive, ports } = merchantFrame(t);
  const opening = connectPaymentHost({ hostOrigin: wallet, signal: life.signal, requiredFeatures: ['fungibleAssets'] });
  assert.equal(sent[0]?.method, 'connect');
  receive(paymentReply(sent[0], { ...account, features: ['fungibleAssets'] }));
  const client = await opening;
  const faucetId = 'mtst1apxtmjhlua0s5vt5sg3ymtnyxclasaf0_qr7qqq9wr6w';
  const asset = { faucetId, amount: '9007199254740993' };
  for (const result of [[asset], [], [{ ...asset, amount: '09001' }], [{ ...asset, amount: '9223372034707292161' }],
    [{ ...asset, faucetId: faucetId.split('_')[0] }], [{ ...asset, faucetId: faucetId.toUpperCase() }],
    // Valid Bech32m checksums for invalid AccountId V1 fields (version, prefix field, suffix high bit).
    ...['mtst1apxtmjhlua0s5vr5sg3ymtnyxc36ey9p', 'mtst1arllllllqqqqqqt5sg3ymtnyxc4yl8fw',
      'mtst1apxtmjhlua0s5vvysg3ymtnyxcfyp9rw'].map(id => [{ ...asset, faucetId: id + '_qr7qqq9wr6w' }]),
    [{ ...asset, noteId: 'private' }], [asset, asset]]) {
    const read = client.requestAssets();
    const request = sent.at(-1)!;
    assert.equal(request.method, 'requestAssets');
    assert.equal('requestId' in request, false);
    const response = { ...request, type: 'result', result };
    receive({ ...response, result: [] }); // A WindowProxy reply could have come from a later document.
    const port = ports.get(request.messageId)!;
    port.postMessage(response);
    if (result.length === 0 || (result.length === 1 && result[0] === asset)) assert.deepEqual(await read, result);
    else await assert.rejects(read, { code: 'unavailable' });
  }
  const lost = client.requestAssets();
  ports.get(sent.at(-1)!.messageId)!.close();
  await assert.rejects(lost, { code: 'unavailable' });
});
