import assert from 'node:assert/strict';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import { attachPaymentFrame, type PaymentFrameOptions } from '../src/dapp/host.ts';
import type { SavedPayment } from '../src/dapp/journal.ts';
import type { PublicPaymentOutput, PaymentResponseFrame } from '../src/dapp/protocol.ts';
import { deferred } from './helpers/payment-frame.ts';

// Identifiers from the ephemeral browser MockChain. These two invoices use identical terms.
const origin = 'https://shop.example', hostOrigin = 'https://wallet.example';
const payer = { id: '0x9aa0b2fbbbf70d416310f9553d4772', address: 'mtst1azd2pvhmh0ms6strzru42028wgcddq9t' };
const recipient = '0x1f54dec1b1066fc120cf25e9d6731a', issuer = '0x05374baea7087bd11e1e860eb0b698';
const transaction = { type: 'send', payload: { senderAddress: payer.address,
  recipientAddress: 'mtst1aq04fhkpkyrxlsfqeuj7n4nnrg7fhlmu', faucetId: 'mtst1aqznwjaw5uy8h5g7r6rqav9knq3r3uw6', noteType: 'public', amount: 10 } };
const fingerprint = 'f2cdcad56d735acfab9a7426df8690fc9616a779b890c26e6536f9ba71c2dcd5';
const word = (n: number) => '0x' + n.toString(16).padStart(64, '0');
const first = { version: 1, network: 'testnet', accountId: payer.id, guardianCommitment: word(16), nonce: 1,
  scanFrom: 11, approvalExpiresAt: 45, proposalId: word(20), txId: word(30), txExpiresAt: 40 } as const;
const second = { ...first, nonce: 2, proposalId: word(21), txId: word(31) };
const nativeOutput = { txId: first.txId, block: 33, noteId: word(50), bytes: Uint8Array.of(3, 5) };
type ReadOutput = NonNullable<PaymentFrameOptions['session']['getPublicPaymentOutput']>;
type Lookup = { method: 'getPublicPaymentOutput'; requestId: string; txId: string; transaction: unknown };
const invoice = (requestId = 'purchase-1', txId = first.txId, bill: unknown = transaction): Lookup => ({
  method: 'getPublicPaymentOutput', requestId, txId, transaction: bill,
});

function frameHost(t: TestContext, reader: ReadOutput, enabled = true, privateP2idSend?: PaymentFrameOptions['privateP2idSend']) {
  const host = new EventTarget(), frame = new EventTarget();
  const replies: PaymentResponseFrame[] = [];
  const waiting = new Map<string, (reply: PaymentResponseFrame) => void>();
  const peer = { postMessage(reply: PaymentResponseFrame, target: string) {
    assert.equal(target, origin);
    replies.push(structuredClone(reply));
    waiting.get(reply.messageId)?.(reply);
  } };
  const page = Object.assign(host, { location: new URL(hostOrigin), top: host, setTimeout, clearTimeout });
  const element = Object.assign(frame, { contentWindow: peer, isConnected: true, ownerDocument: { defaultView: page, documentElement: {} } });
  const priorWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const priorObserver = Object.getOwnPropertyDescriptor(globalThis, 'MutationObserver');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: page });
  Object.defineProperty(globalThis, 'MutationObserver', { configurable: true, value: class { observe() {} disconnect() {} } });
  const nonce = crypto.randomUUID(), life = new AbortController();
  const rows = new Map<string, SavedPayment>([['purchase-1', { fingerprint, operation: { ...first } }],
    ['purchase-2', { fingerprint, operation: { ...second } }]]);
  const unexpected = () => assert.fail('A public output read must never initiate an approval, spend, general status lookup or storage write.');
  const session = { ...payer, signal: life.signal, tokenId: issuer, getPublicPaymentOutput: reader, getPrivateSendReceipt: unexpected,
    authorize: unexpected, prepareSend: unexpected, cancelReview: unexpected, getOperationStatus: unexpected };
  const journal: PaymentFrameOptions['journal'] = {
    get: async key => key.origin === origin && key.accountId === payer.id && key.network === 'testnet' ? rows.get(key.requestId) : undefined,
    decide: unexpected, onOperationUpdate: unexpected,
  };
  const dispose = attachPaymentFrame({ frame: element as unknown as HTMLIFrameElement, expectedOrigin: origin,
    publicPaymentOutput: enabled, privateP2idSend, session, signal: life.signal, confirmPayment: unexpected, reviewRequest: unexpected, journal });
  t.after(() => {
    dispose();
    if (priorWindow) Object.defineProperty(globalThis, 'window', priorWindow); else Reflect.deleteProperty(globalThis, 'window');
    if (priorObserver) Object.defineProperty(globalThis, 'MutationObserver', priorObserver); else Reflect.deleteProperty(globalThis, 'MutationObserver');
  });
  const header = (message: object) => ({ protocol: 'gotty:payment', type: 'request', version: 2, nonce, messageId: crypto.randomUUID(), ...message });
  function send(message: object, eventOrigin = origin, source: object = peer) {
    const event = Object.assign(new Event('message'), { origin: eventOrigin, source, data: structuredClone(message) });
    page.dispatchEvent(Object.defineProperty(event, 'isTrusted', { value: true }));
  }
  async function ask(fields: object) {
    const message = header(fields);
    const received = new Promise<PaymentResponseFrame>(resolve => waiting.set(message.messageId, resolve));
    send(message);
    try { return await received; } finally { waiting.delete(message.messageId); }
  }
  async function open() {
    const reply = await ask({ method: 'connect', requiredFeatures: ['publicPaymentOutput'] });
    assert.equal(reply.type, 'result');
  }
  return { rows, session, replies, life, header, open, ask, send, journal };
}

test('the host binds the frozen private recipient before sharing an address or reading an invoice', async t => {
  for (const mode of ['wrong first pin', 'remove pin', 'add pin', 'change pin', 'add pin after refusal'] as const) await t.test(mode, async t => {
    const unexpected = () => assert.fail('A recipient negotiation must not start a financial operation.');
    const permission = { recipientId: transaction.payload.recipientAddress, outbox: { get: unexpected, save: unexpected, acknowledge: unexpected },
      confirmDisclosure: unexpected, confirmPayment: unexpected, confirmDelivery: unexpected };
    const frame = frameHost(t, unexpected, false, permission);
    permission.recipientId = issuer;
    const journalRead = t.mock.method(frame.journal, 'get', unexpected);
    const connect = (pin?: string) => frame.send(frame.header({ method: 'connect', requiredFeatures: ['privateP2idSend'],
      ...(pin !== undefined && { expectedRecipientId: pin }) }));
    if (mode === 'add pin after refusal') {
      frame.send(frame.header({ method: 'connect', requiredFeatures: ['privateSwapFill', 'privateP2idSend'] }));
      assert.equal(frame.replies[0]?.type, 'error');
    } else if (mode !== 'wrong first pin') {
      const pin = mode === 'add pin' ? undefined : recipient;
      connect(pin);
      connect(pin);
      assert.deepEqual(frame.replies.map(r => r.type === 'result' && r.result), Array(2).fill({ address: payer.address,
        network: 'testnet', features: ['privateP2idSend'], ...(pin !== undefined && { expectedRecipientId: pin }) }));
    }
    const before = frame.replies.length;
    connect(mode === 'remove pin' ? undefined : mode.startsWith('add pin') ? recipient : issuer);
    const rejection = frame.replies[before];
    assert.ok(rejection?.type === 'error');
    assert.equal(rejection.code, 'unsupported_feature');
    assert.ok(!JSON.stringify(frame.replies.slice(before)).includes(payer.address));
    const rejected = frame.replies.length;
    connect();
    frame.send(frame.header({ method: 'getPaymentStatus', requestId: 'purchase-1' }));
    await nextTurn();
    assert.equal(journalRead.mock.callCount(), 0);
    assert.equal(frame.replies.length, rejected);
  });
});

test('two legacy journal rows with identical public terms release only their own output, under a new grant', { timeout: 5000 }, async t => {
  const read = t.mock.fn<ReadOutput>(async ({ txId, operation, recipientId, faucetId, amount }) => {
    assert.equal(recipientId, recipient);
    assert.equal(faucetId, issuer);
    assert.equal(amount, 10n);
    assert.equal(txId, operation.txId);
    return { ...nativeOutput, txId, noteId: operation.nonce === 1 ? word(50) : word(51) };
  });
  const { rows, open, ask, send, header, replies } = frameHost(t, read);
  await open();
  send(header(invoice()), 'https://someone-else.example');
  send(header(invoice()), origin, {});
  send(header({ ...invoice(), nonce: crypto.randomUUID() }));
  rows.set('private-order', { fingerprint: 'privateP2idSend:' + fingerprint, operation: first });
  rows.set('proposal', { fingerprint, operation: { ...first, txId: undefined, txExpiresAt: undefined } });
  rows.set('wrong-account', { fingerprint, operation: { ...first, accountId: recipient } });
  rows.set('denied', { fingerprint, denied: true });
  const changed = { ...transaction, payload: { ...transaction.payload, amount: 11 } };
  for (const request of [invoice('purchase-1', second.txId), invoice('purchase-2', first.txId), invoice('private-order'),
    invoice('proposal'), invoice('missing'), invoice('denied'), invoice('wrong-account'), invoice('purchase-1', first.txId, changed)]) {
    const reply = await ask(request);
    assert.equal(reply.type, 'result');
    assert.equal(reply.result, null);
  }
  assert.equal(read.mock.callCount(), 0);
  assert.equal(replies.length, 9);
  for (const [id, op, noteId] of [['purchase-1', first, word(50)], ['purchase-2', second, word(51)]] as const) {
    const reply = await ask(invoice(id, op.txId));
    assert.equal(reply.type, 'result');
    assert.deepEqual(reply.result, { txId: op.txId, noteId, block: 33, noteBytes: 'AwU=' });
  }
  assert.equal(read.mock.callCount(), 2);
});

test('a replaced or removed reservation cannot release an output after the native read began', { timeout: 5000 }, async t => {
  let replace: () => void = () => {};
  const { rows, open, ask } = frameHost(t, async () => { replace(); return nativeOutput; });
  await open();
  const changes = [{ proposalId: word(200) }, { guardianCommitment: word(17) }, { nonce: 2 }, { scanFrom: 12 },
    { approvalExpiresAt: 48 }, { txId: second.txId }, { txExpiresAt: 41 }, { accountId: recipient }];
  const mutations: (() => void)[] = changes.map(change => () => Object.assign(rows.get('purchase-1')!.operation!, change));
  mutations.push(() => rows.set('purchase-1', { fingerprint: 'privateSwapFill:' + fingerprint, operation: first }),
    () => rows.delete('purchase-1'));
  for (replace of mutations) {
    rows.set('purchase-1', { fingerprint, operation: { ...first } });
    const reply = await ask(invoice());
    assert.equal(reply.type, 'result');
    assert.equal(reply.result, null);
  }
});

test('cancelling an output read targets its grant and invoice, suppresses late replies and allows a later read', { timeout: 5000 }, async t => {
  const started = deferred<AbortSignal>(), delayed = deferred<PublicPaymentOutput>();
  const read = t.mock.fn<ReadOutput>(async ({ signal }) => {
    started.resolve(signal!);
    return delayed.promise;
  });
  const { open, send, ask, header, replies, life } = frameHost(t, read);
  await open();
  const readFrame = header(invoice());
  send(readFrame);
  const scope = await started.promise;
  const cancel = { ...header({}), messageId: readFrame.messageId, method: 'cancelPublicPaymentOutput', requestId: 'purchase-1', txId: first.txId };
  send({ ...cancel, txId: second.txId });
  send({ ...cancel, requestId: 'purchase-2' });
  send({ ...cancel, messageId: crypto.randomUUID() });
  send({ ...cancel, nonce: crypto.randomUUID() });
  assert.equal(scope.aborted, false);
  send(cancel);
  assert.equal(scope.aborted, true);
  assert.equal(life.signal.aborted, false);
  delayed.resolve(nativeOutput);
  await nextTurn();
  assert.equal(replies.length, 1);
  const reply = await ask(invoice());
  assert.equal(reply.type, 'result');
  assert.deepEqual(reply.result, { txId: first.txId, noteId: word(50), block: 33, noteBytes: 'AwU=' });
});

test('the host enforces its own read deadline and drops the result after selection changes', { timeout: 5000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let started = deferred<AbortSignal>(), delayed = deferred<PublicPaymentOutput>();
  const { open, ask, send, header, replies, session } = frameHost(t, async ({ signal }) => {
    started.resolve(signal!);
    return delayed.promise;
  });
  await open();
  const bounded = ask(invoice());
  const firstSignal = await started.promise;
  t.mock.timers.tick(60_000);
  const timeout = await bounded;
  assert.equal(firstSignal.aborted, true);
  assert.equal(timeout.type, 'error');
  assert.equal(timeout.code, 'unavailable');
  delayed.resolve(nativeOutput);
  await nextTurn();

  started = deferred<AbortSignal>();
  delayed = deferred<PublicPaymentOutput>();
  send(header(invoice()));
  const secondSignal = await started.promise;
  session.id = recipient;
  delayed.resolve(nativeOutput);
  await nextTurn();
  assert.equal(secondSignal.aborted, true);
  assert.deepEqual(replies.map(reply => reply.type), ['result', 'error', 'event']);
});

test('a host requires explicit permission to share a public output, even when the session can read it', { timeout: 5000 }, async t => {
  const read = t.mock.fn<ReadOutput>(async () => nativeOutput);
  const { ask } = frameHost(t, read, false);
  const refused = await ask({ method: 'connect', requiredFeatures: ['publicPaymentOutput'] });
  assert.equal(refused.type, 'error');
  assert.equal(refused.code, 'unsupported_feature');
  const publicGrant = await ask({ method: 'connect', version: 1 });
  assert.equal(publicGrant.type, 'result');
  assert.deepEqual(publicGrant.result, { address: payer.address, network: 'testnet' });
  assert.equal(read.mock.callCount(), 0);
});

test('a host checks elapsed time after storage and verification even when queued timers have not run', { timeout: 5000 }, async t => {
  let clock = 0, stall: 'journal' | 'native' | 'none' = 'journal';
  t.mock.method(performance, 'now', () => clock);
  const read = t.mock.fn<ReadOutput>(async () => {
    if (stall === 'native') clock += 60_000;
    return nativeOutput;
  });
  const { open, ask, journal } = frameHost(t, read);
  const original = journal.get.bind(journal);
  t.mock.method(journal, 'get', async (...args: Parameters<typeof original>) => {
    if (stall === 'journal') clock += 60_001;
    return original(...args);
  });
  await open();
  for (stall of ['journal', 'native'] as const) {
    const reply = await ask(invoice());
    assert.equal(reply.type, 'error');
    assert.equal(reply.code, 'unavailable');
    assert.equal(read.mock.callCount(), stall === 'journal' ? 0 : 1);
  }
  stall = 'none';
  const reply = await ask(invoice());
  assert.equal(reply.type, 'result');
  assert.deepEqual(reply.result, { txId: first.txId, noteId: nativeOutput.noteId, block: 33, noteBytes: 'AwU=' });
});
