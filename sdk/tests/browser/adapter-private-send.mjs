import assert from 'node:assert/strict';
import { issuer, recipient, sender } from './dapp/accounts.js';

const invoice = 'react-private-merchant';
const invoiceKey = 'test-private-invoice:' + invoice;
const fileKey = 'test-received-file:' + invoice;

async function beginFunding(frame, method, to) {
  await frame.evaluate(({ method, to }) => {
    const tx = window.privateTransaction(to);
    window.funding = (method === 'requestSend'
      ? window.checkoutWallet.requestSend(tx.payload)
      : window.checkoutWallet.requestTransaction(tx))
      .then(txId => ({ txId }), error => ({ error: error.name }));
  }, { method, to });
}

async function beginDelivery(frame, mode) {
  await frame.evaluate(({ invoice, fileKey, mode }) => {
    const adapter = window.checkoutWallet.wallet.adapter;
    window.delivery = adapter.receivePrivatePayment(invoice, async ({ noteId, bytes }, signal) => {
      signal.throwIfAborted();
      if (mode === 'storage-failure') throw Error('Merchant storage is unavailable');
      const encoded = JSON.stringify({ noteId, bytes: Array.from(bytes) });
      const previous = localStorage.getItem(fileKey);
      if (previous !== null && previous !== encoded) throw Error('Unexpected replacement file');
      localStorage.setItem(fileKey, encoded);
      if (mode === 'interrupt') await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    }).then(result => ({ result }), error => ({ error: error.name }));
  }, { invoice, fileKey, mode });
}

export async function testPrivateSendAdapter(page, origins, frame, decide) {
  const url = new URL('/react/wallet.html', origins.merchant);
  url.searchParams.set('host', origins.host);
  url.searchParams.set('privateSend', invoice);
  url.searchParams.set('outputs', '1');
  await frame.goto(url.href);
  await page.evaluate(() => {
    window.lab.enablePrivateSends();
    window.lab.setPublicOutput(true);
  });
  await page.getByRole('button', { name: 'Share Miden address' }).click();
  async function connect() {
    await frame.getByRole('button', { name: 'Connect wallet' }).click();
    await frame.getByText(sender.address, { exact: true }).waitFor();
  }
  await connect();
  assert.equal(await frame.evaluate(() => typeof window.checkoutWallet.wallet.adapter.receivePrivatePayment), 'function');
  for (const method of ['requestSend', 'requestTransaction']) {
    await beginFunding(frame, method, sender.address);
    assert.ok((await frame.evaluate(() => window.funding)).error);
    assert.equal(await frame.evaluate(key => localStorage.getItem(key), invoiceKey), null);
  }
  await beginFunding(frame, 'requestSend');
  await decide(page, 'send-disclosure', true);
  assert.equal(await frame.evaluate(key => JSON.parse(localStorage.getItem(key)).payload.noteType, invoiceKey), 'private');
  await decide(page, 'private-payment', true);
  const { txId } = await frame.evaluate(() => window.funding);
  assert.match(txId, /^0x[0-9a-f]{64}$/);
  const status = () => frame.evaluate(id => window.checkoutWallet.wallet.adapter.getPaymentStatus(id), invoice);
  assert.deepEqual(await status(), { status: 'included', txId, block: 29 });
  assert.equal(await frame.evaluate(txId => window.checkoutWallet.waitForTransaction(txId, 1000)
    .then(() => 'unexpected output', error => error.name), txId), 'GottyPaymentOutputError');
  assert.equal(await frame.evaluate(key => localStorage.getItem(key), fileKey), null);
  assert.deepEqual(await page.evaluate(() => window.lab.effects.prompts), ['send-disclosure', 'private-payment']);

  // The host still holds the paid invoice for Y. A new merchant configured for X must receive no account or file.
  const wrongPin = new URL(url);
  wrongPin.searchParams.set('pin', issuer.id);
  await frame.goto(wrongPin.href);
  await page.evaluate(() => {
    window.wrongPinMessages = [];
    window.addEventListener('message', event => {
      if (event.source === document.querySelector('#partner').contentWindow && event.data?.protocol === 'gotty:payment') {
        window.wrongPinMessages.push(event.data.method);
      }
    });
    window.lab.grantAgain();
  });
  await frame.getByRole('button', { name: 'Connect wallet' }).click();
  await frame.waitForFunction(() => window.connectFailure || window.checkoutWallet?.connected);
  assert.equal(await frame.evaluate(() => window.checkoutWallet.connected), false);
  assert.deepEqual(await frame.evaluate(async id => {
    let files = 0;
    try {
      await window.checkoutWallet.wallet.adapter.receivePrivatePayment(id, async () => { files++; });
      return { rejected: false, files };
    } catch { return { rejected: true, files }; }
  }, invoice), { rejected: true, files: 0 });
  const attempts = await page.evaluate(() => window.wrongPinMessages);
  assert.ok(attempts.includes('connect'));
  assert.ok(attempts.every(method => method === 'connect' || method === 'disconnect'));
  assert.deepEqual(await page.evaluate(() => window.lab.effects.prompts), ['send-disclosure', 'private-payment']);
  await frame.goto(url.href);
  await page.evaluate(() => window.lab.grantAgain());
  await connect();

  const original = await page.evaluate(async id => {
    const { file } = await window.lab.savedDelivery(id);
    return { noteId: file.noteId, bytes: Array.from(file.bytes) };
  }, invoice);
  const acknowledged = () => page.evaluate(async id => (await window.lab.savedDelivery(id)).acknowledged === true, invoice);
  await beginDelivery(frame, 'storage-failure');
  await decide(page, 'share-file', true);
  assert.ok((await frame.evaluate(() => window.delivery)).error);
  assert.equal(await acknowledged(), false);

  await beginDelivery(frame, 'interrupt');
  await decide(page, 'share-file', true);
  await frame.waitForFunction(key => localStorage.getItem(key) !== null, fileKey);
  await frame.goto(url.href);
  await page.evaluate(() => window.lab.grantAgain());
  await connect();
  assert.equal(await acknowledged(), false);
  assert.deepEqual(await frame.evaluate(key => JSON.parse(localStorage.getItem(key)), fileKey), original);
  assert.deepEqual(await status(), { status: 'included', txId, block: 29 });
  await beginFunding(frame, 'requestTransaction');
  assert.deepEqual(await frame.evaluate(() => window.funding), { txId });
  await beginDelivery(frame, 'complete');
  const prompt = await decide(page, 'share-file', true);
  assert.equal(prompt.txId, txId);
  assert.equal(prompt.noteId, original.noteId);
  assert.equal(prompt.recipientId, recipient.id);
  assert.deepEqual(await frame.evaluate(() => window.delivery), { result: { state: 'acknowledged' } });
  assert.equal(await acknowledged(), true);
  assert.equal(await page.evaluate(() => window.lab.effects.authorizations.length), 1);
  assert.equal(await page.evaluate(() => window.lab.observedOnChain()), 1);
}
