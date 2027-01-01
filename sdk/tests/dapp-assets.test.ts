import assert from 'node:assert/strict';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import { attachPaymentFrame, type FungibleAssetsFrameOptions } from '../src/dapp/host.ts';
import { attachPaymentFrame as attachPackaged } from '@gotty/miden/dapp';
import { accountIdHex } from '../src/dapp/account-id.ts';
import type { AssetResultFrame } from '../src/dapp/protocol.ts';
import { captureReports } from './helpers/notification-reports.ts';
import { entryContracts } from './helpers/entry-contracts.ts';
import { deferred, hostFrame } from './helpers/payment-frame.ts';

const hostTest = entryContracts(attachPaymentFrame, attachPackaged);
const origin = 'https://commerce.example', wallet = 'https://wallet.example';
const payer = { id: '0x9aa0b2fbbbf70d416310f9553d4772', address: 'mtst1azd2pvhmh0ms6strzru42028wgcddq9t' };
const asset = { faucetId: 'mtst1apxtmjhlua0s5vt5sg3ymtnyxclasaf0_qr7qqq9wr6w', amount: '9007199254740993' };
type Consent = FungibleAssetsFrameOptions['fungibleAssets']['confirmDisclosure'];
type Read = FungibleAssetsFrameOptions['session']['getFungibleBalances'];

function reader(t: TestContext, confirm: Consent, read: Read, shared?: { host: EventTarget; life: AbortController }) {
  const frame = hostFrame(t, origin, wallet, shared?.host);
  const life = shared?.life ?? new AbortController();
  const session = { ...payer, signal: life.signal, getFungibleBalances: read };
  const permission = { confirmDisclosure: confirm };
  attachPaymentFrame({ frame: frame.element, expectedOrigin: origin, signal: life.signal, session, fungibleAssets: permission });
  function request(sequence: number, header = frame.header({ method: 'requestAssets', sequence }), eventOrigin?: string, source?: object) {
    const { port1, port2 } = new MessageChannel();
    t.after(() => { port1.close(); port2.close(); });
    const received = new Promise<AssetResultFrame>(resolve => { port1.onmessage = event => resolve(event.data); });
    frame.send(header, eventOrigin, source, [port2]);
    return { header, received, port: port1 };
  }
  const open = () => frame.ask({ method: 'connect', requiredFeatures: ['fungibleAssets'] });
  return { ...frame, open, life, session, permission, request,
    grant: (consent: Consent) => attachPaymentFrame({ frame: frame.element, expectedOrigin: origin, signal: life.signal, session, fungibleAssets: { confirmDisclosure: consent } }) };
}

test('a rejected host notification does not interfere with replacing or closing a frame grant', async t => {
  const frame = hostFrame(t, origin, wallet);
  const reports = captureReports(t);
  const { signal } = new AbortController();
  const options = {
    frame: frame.element, expectedOrigin: origin, signal,
    session: { ...payer, signal, getFungibleBalances: async () => [] },
    fungibleAssets: { confirmDisclosure: () => true },
  };
  const replaced = new Error('Replaced'), closed = new Error('Closed');
  const old = attachPaymentFrame({ ...options, onClose: () => { throw replaced; } });
  const current = attachPaymentFrame({ ...options, onClose: async () => { throw closed; } });
  old();
  current();
  current();
  await nextTurn();
  assert.deepEqual(reports, [replaced, closed]);
});

hostTest('a new selection made during grant replacement is the only one that can answer the frame', async (t, attach) => {
  const frame = hostFrame(t, origin, wallet);
  const { signal } = new AbortController();
  const options = {
    frame: frame.element, expectedOrigin: origin, signal,
    session: { ...payer, signal, getFungibleBalances: async () => [] },
    fungibleAssets: { confirmDisclosure: () => true },
  };
  const selected = { ...options.session, id: '0x1f54dec1b1066fc120cf25e9d6731a', address: 'mtst1aq04fhkpkyrxlsfqeuj7n4nnrg7fhlmu' };
  const closed = t.mock.fn();
  const old = attach({ ...options, onClose: () => { attach({ ...options, session: selected, onClose: closed }); } });
  assert.throws(() => attach(options), { code: 'disconnected' });
  old();
  const connect = () => frame.send(frame.header({ method: 'connect', requiredFeatures: ['fungibleAssets'] }));
  connect();
  assert.deepEqual(frame.replies.map(r => r.type === 'result' && r.result), [
    { address: selected.address, network: 'testnet', features: ['fungibleAssets'] },
  ]);
  const stop = attach(options);
  assert.equal(closed.mock.callCount(), 1);
  stop();
  connect();
  assert.deepEqual(frame.replies.map(r => r.type), ['result', 'event']);
});

hostTest('a failed status lookup after selection changes disconnects the frame without replying for the old payer', async (t, attach) => {
  const frame = hostFrame(t, origin, wallet);
  const { signal } = new AbortController();
  const unexpected = () => assert.fail('A status read cannot start a payment.');
  const started = deferred<void>(), finish = deferred<void>();
  const session = { ...payer, signal, tokenId: asset.faucetId, prepareSend: unexpected, authorize: unexpected, cancelReview: unexpected,
    getOperationStatus: async () => { started.resolve(); await finish.promise; throw new Error('Session closed'); } };
  const operation = { version: 1, network: 'testnet', accountId: payer.id, guardianCommitment: '0x' + '11'.repeat(32),
    proposalId: '0x' + '22'.repeat(32), nonce: 1, scanFrom: 10, approvalExpiresAt: 16 } as const;
  const journal = { onOperationUpdate: unexpected, decide: unexpected, get: async () => ({ fingerprint: 'a'.repeat(64), operation }) };
  attach({ frame: frame.element, expectedOrigin: origin, signal, session, journal, reviewRequest: unexpected, confirmPayment: unexpected });
  await frame.ask({ version: 1, method: 'connect' });
  frame.send(frame.header({ version: 1, method: 'getPaymentStatus', requestId: 'original' }));
  await started.promise;
  session.id = '0x1f54dec1b1066fc120cf25e9d6731a';
  finish.resolve();
  await nextTurn();
  assert.deepEqual(frame.replies.map(r => r.type), ['result', 'event']);
});

hostTest('closing a prior grant cannot switch the payer chosen for the next one', async (t, attach) => {
  const frame = hostFrame(t, origin, wallet);
  const { signal } = new AbortController();
  const session = { ...payer, signal, getFungibleBalances: async () => [] };
  const options = { frame: frame.element, expectedOrigin: origin, signal, session, fungibleAssets: { confirmDisclosure: () => true } };
  attach({ ...options, onClose: () => { session.id = '0x1f54dec1b1066fc120cf25e9d6731a'; } });
  assert.throws(() => attach(options), { code: 'disconnected' });
  frame.send(frame.header({ method: 'connect', requiredFeatures: ['fungibleAssets'] }));
  assert.equal(frame.replies.length, 0);
});

test('one session keeps its balance and payment dialogs distinct across frames and releases the turn on revocation', { timeout: 5000 }, async t => {
  const shop = 'https://invoices.example';
  const payment = hostFrame(t, shop, wallet), life = new AbortController();
  const invoiceShown = deferred<void>(), invoiceChoice = deferred<boolean>(), assetChoice = deferred<boolean>();
  const journalDecision = t.mock.fn(async () => true);
  const unexpected = () => { throw Error('A declined test invoice cannot prepare or authorize a payment.'); };
  attachPaymentFrame({ frame: payment.element, expectedOrigin: shop, signal: life.signal,
    session: { ...payer, signal: life.signal, tokenId: asset.faucetId, prepareSend: unexpected, authorize: unexpected,
      getOperationStatus: unexpected, cancelReview: unexpected },
    journal: { get: async () => undefined, decide: journalDecision, onOperationUpdate: unexpected },
    reviewRequest: () => { invoiceShown.resolve(); return invoiceChoice.promise; }, confirmPayment: unexpected });
  const v1 = (fields: object) => payment.ask({ version: 1, ...fields });
  const request = () => v1({ method: 'requestPayment', requestId: 'original-invoice', transaction: { type: 'send',
    payload: { senderAddress: payer.address, recipientAddress: 'mtst1aq04fhkpkyrxlsfqeuj7n4nnrg7fhlmu',
      faucetId: '0x4cbdcaffe75f0a317482224dae6436', noteType: 'public', amount: 3 } } });
  const status = async () => {
    const reply = await v1({ method: 'getPaymentStatus', requestId: 'original-invoice' });
    assert.equal(reply.type, 'result');
    return reply.result;
  };
  assert.equal((await v1({ method: 'connect' })).type, 'result');
  const confirm = t.mock.fn(() => assetChoice.promise), read = t.mock.fn(async () => [asset]);
  const balances = reader(t, confirm, read, { host: payment.host, life });
  await balances.open();
  balances.request(1);
  assert.equal(confirm.mock.callCount(), 1);
  const busy = await Promise.race([request(), invoiceShown.promise.then(() => 'overlapping invoice dialog' as const)]);
  assert.ok(typeof busy === 'object' && busy.type === 'error' && busy.code === 'busy', JSON.stringify(busy));
  assert.equal(journalDecision.mock.callCount(), 0);
  assert.deepEqual(await status(), { status: 'unknown' });

  // The host's old disclosure callback deliberately ignores revocation.
  balances.element.dispatchEvent(new Event('load'));
  const invoice = request();
  await invoiceShown.promise;
  balances.grant(() => true);
  await balances.open();
  assetChoice.resolve(true);
  const held = await balances.request(1).received;
  assert.equal(held.type, 'error');
  assert.equal(held.code, 'busy');
  assert.equal(read.mock.callCount(), 0);
  assert.deepEqual(await status(), { status: 'pending' });
  invoiceChoice.resolve(false);
  const decision = await invoice;
  assert.equal(decision.type, 'result');
  assert.deepEqual(decision.result, { status: 'denied' });
  assert.equal(journalDecision.mock.callCount(), 1);
  assert.equal((await balances.request(2).received).type, 'result');
  assert.equal(read.mock.callCount(), 1);
});

test('a balances-only host rejects invoice reads, serializes consent and never replays a portfolio', { timeout: 5000 }, async t => {
  const decision = deferred<boolean>();
  const confirm = t.mock.fn<Consent>(async (request, signal) => {
    assert.equal(signal.aborted, false);
    assert.deepEqual(request, { origin, accountId: payer.id, address: payer.address, network: 'testnet' });
    return decision.promise;
  });
  const read = t.mock.fn<Read>(async () => [asset]);
  const frame = reader(t, confirm, read);
  assert.equal((await frame.ask({ version: 1, method: 'connect' })).type, 'error');
  assert.equal((await frame.ask({ method: 'connect', requiredFeatures: ['fungibleAssets', 'publicPaymentOutput'] })).type, 'error');
  assert.equal((await frame.open()).type, 'result');
  assert.equal((await frame.ask({ method: 'getPaymentStatus', requestId: 'earlier-real-order' })).type, 'error');
  assert.equal((await frame.ask({ method: 'requestPayment', requestId: 'previous-order', transaction: {} })).type, 'error');
  const fields = frame.header({ method: 'requestAssets', sequence: 1 });
  frame.send(fields); // a read without a private reply channel must not prompt
  frame.request(1, fields, 'https://third.example');
  frame.request(1, fields, origin, {});
  frame.request(1, { ...fields, nonce: crypto.randomUUID() });
  await nextTurn();
  assert.equal(confirm.mock.callCount(), 0);
  frame.permission.confirmDisclosure = () => false; // the original grant captured its callback
  const first = frame.request(1, fields);
  assert.equal(confirm.mock.callCount(), 1);
  assert.equal(read.mock.callCount(), 0);
  assert.deepEqual(await frame.request(1, fields).received, { ...fields, type: 'error', code: 'unavailable' });
  const second = frame.request(2);
  assert.deepEqual(await second.received, { ...second.header, type: 'error', code: 'busy' });
  decision.resolve(true);
  assert.deepEqual(await first.received, { ...fields, type: 'result', result: [asset] });
  assert.equal(accountIdHex(asset.faucetId, 'testnet'), '0x4cbdcaffe75f0a317482224dae6436');
  assert.deepEqual(await frame.request(1, fields).received, { ...fields, type: 'error', code: 'unavailable' });
  assert.equal(confirm.mock.callCount(), 1);
  assert.equal(read.mock.callCount(), 1);
  assert.doesNotMatch(JSON.stringify(frame.replies), /9007199254740993|_qr7qqq9wr6w/);
});

test('denial and an unavailable vault have distinct results from consent to an empty vault', { timeout: 5000 }, async t => {
  let allow = false, fail = true;
  const read = t.mock.fn<Read>(async () => { if (fail) throw Error('private service origin'); return []; });
  const frame = reader(t, () => allow, read);
  await frame.open();
  const denied = frame.request(1);
  assert.deepEqual(await denied.received, { ...denied.header, type: 'error', code: 'denied' });
  assert.equal(read.mock.callCount(), 0);
  allow = true;
  const failed = frame.request(2);
  assert.deepEqual(await failed.received, { ...failed.header, type: 'error', code: 'unavailable' });
  fail = false;
  const empty = frame.request(3);
  assert.deepEqual(await empty.received, { ...empty.header, type: 'result', result: [] });
});

test('a changing account or navigated document cannot finish a previously consented private read', { timeout: 5000 }, async t => {
  for (const change of ['selection during consent', 'load during read', 'revoked during read'] as const) await t.test(change, async t => {
    const consent = deferred<boolean>(), vault = deferred<typeof asset[]>(), started = deferred<void>();
    let readSignal: AbortSignal | undefined;
    const read = t.mock.fn<Read>(async ({ signal }) => { readSignal = signal; started.resolve(); return vault.promise; });
    const frame = reader(t, () => consent.promise, read);
    await frame.open();
    const request = frame.request(1);
    const finished = t.mock.fn();
    void request.received.then(finished);
    if (change === 'selection during consent') frame.session.id = '0x1f54dec1b1066fc120cf25e9d6731a';
    consent.resolve(true);
    if (change !== 'selection during consent') {
      await started.promise;
      if (change === 'load during read') frame.element.dispatchEvent(new Event('load'));
      else frame.life.abort();
      assert.equal(readSignal?.aborted, true);
    }
    vault.resolve([asset]);
    await nextTurn();
    assert.equal(read.mock.callCount(), change === 'selection during consent' ? 0 : 1);
    assert.equal(finished.mock.callCount(), 0);
    assert.deepEqual(frame.replies.map(r => r.type), ['result', 'event']);
  });
});


test('ending a read releases its slot even when the previous host prompt ignores its signal', { timeout: 5000 }, async t => {
  for (const end of ['replace the grant', 'expire the read'] as const) await t.test(end, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const old = deferred<boolean>(), current = deferred<boolean>();
    let next = old;
    const confirm = t.mock.fn<Consent>(() => next.promise);
    const read = t.mock.fn<Read>(async () => [asset]);
    const frame = reader(t, confirm, read);
    await frame.open();
    const first = frame.request(1);
    if (end === 'replace the grant') {
      frame.grant(confirm);
      await frame.open();
    } else {
      t.mock.timers.tick(60_000);
      assert.deepEqual(await first.received, { ...first.header, type: 'error', code: 'unavailable' });
    }
    next = current;
    const second = frame.request(2);
    assert.equal(confirm.mock.callCount(), 2);
    old.resolve(true);
    await nextTurn();
    assert.equal(read.mock.callCount(), 0);
    const overlapping = frame.request(3);
    assert.deepEqual(await overlapping.received, { ...overlapping.header, type: 'error', code: 'busy' });
    current.resolve(true);
    assert.deepEqual(await second.received, { ...second.header, type: 'result', result: [asset] });
    const later = frame.request(4);
    assert.deepEqual(await later.received, { ...later.header, type: 'result', result: [asset] });
    assert.equal(confirm.mock.callCount(), 3);
    assert.equal(read.mock.callCount(), 2);
  });
});
