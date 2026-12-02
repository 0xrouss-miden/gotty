import assert from 'node:assert/strict';
import { NoteFile } from '@miden-sdk/miden-sdk';
import { issuer, recipient, sender } from './dapp/accounts.js';
import { payoutFile, payoutId } from './dapp/payout.js';

const order = 'checkout-private-payout';
const claim = { accountId: sender.id, noteId: payoutId, faucetId: issuer.id, amount: 211 };

async function open(frame, origins, id = order) {
  const url = new URL('/react/wallet.html', origins.merchant);
  url.searchParams.set('host', origins.host);
  url.searchParams.set('payout', id);
  await frame.goto(url.href);
}

async function connect(frame, account = sender) {
  await frame.getByRole('button', { name: 'Connect wallet' }).click();
  await frame.getByText(account.address, { exact: true }).waitFor();
}

async function begin(frame, method, bytes = payoutFile, changes = {}) {
  await frame.evaluate(({ method, bytes, changes }) => {
    const tx = window.payout.transaction(bytes);
    Object.assign(tx.payload, changes);
    window.claimResult = Promise.resolve().then(() => method === 'requestConsume'
      ? window.checkoutWallet.requestConsume(tx.payload)
      : window.checkoutWallet.requestTransaction(tx)).then(txId => ({ txId }), error => ({ error: window.payout.failure(error) }));
  }, { method, bytes, changes });
}

export async function testPayoutAdapter(page, origins, frame, decide) {
  await open(frame, origins);
  await page.evaluate(() => {
    window.claimPosts = 0;
    window.addEventListener('message', e => {
      if (e.source === document.querySelector('#partner').contentWindow && e.data?.method === 'requestPrivateClaim') window.claimPosts++;
    });
    window.lab.enablePrivateClaims();
  });
  await page.getByRole('button', { name: 'Share Miden address' }).click();
  await connect(frame);
  assert.equal(await frame.evaluate(() => typeof window.checkoutWallet.requestConsume), 'function');
  for (const changes of [{ amount: 1.5 }, { noteBytes: 'AA' }, { noteType: 'public' }]) {
    await begin(frame, 'requestConsume', payoutFile, changes);
    assert.ok((await frame.evaluate(() => window.claimResult)).error);
  }
  assert.deepEqual(await frame.evaluate(() => window.payout.reservations), []);
  await frame.evaluate(() => window.payout.status()); // A later message on the same window drains previous posts.
  assert.equal(await page.evaluate(() => window.claimPosts), 0);

  await begin(frame, 'requestConsume');
  await decide(page, 'claim-disclosure', true);
  await decide(page, 'claim', true);
  const { txId } = await frame.evaluate(() => window.claimResult);
  assert.match(txId, /^0x[0-9a-f]{64}$/);
  assert.deepEqual(await frame.evaluate(() => window.payout.reservations), [claim]);
  const receipt = { status: 'included', txId, block: 29 };
  await open(frame, origins);
  await page.evaluate(() => window.lab.grantAgain());
  await connect(frame);
  assert.deepEqual(await frame.evaluate(() => window.payout.status()), receipt);
  await begin(frame, 'requestTransaction');
  assert.deepEqual(await frame.evaluate(() => window.claimResult), { txId });
  assert.equal(await page.evaluate(() => window.lab.effects.authorizations.length), 1);

  await page.evaluate(() => window.lab.grantOtherAccount());
  await frame.getByText('Disconnected', { exact: true }).waitFor();
  await connect(frame, recipient);
  assert.deepEqual(await frame.evaluate(() => window.payout.status()), { status: 'unknown' });
  await open(frame, origins, 'different-payout-order');
  await page.evaluate(() => window.lab.grantAgain());
  await connect(frame);
  await begin(frame, 'requestTransaction');
  await decide(page, 'claim-disclosure', true);
  assert.deepEqual(await frame.evaluate(() => window.claimResult), {
    error: { name: 'GottyPrivateClaimUnavailableError', exported: true, requestId: 'different-payout-order' },
  });
  assert.deepEqual(await frame.evaluate(() => window.payout.status()), { status: 'unknown' });
  assert.deepEqual(await page.evaluate(() => window.lab.effects.prompts), ['claim-disclosure', 'claim', 'claim-disclosure']);
}

export async function testRawPayoutAdapter(page, origins, frame, decide) {
  const file = NoteFile.deserialize(Uint8Array.from(Buffer.from(payoutFile, 'base64')));
  const raw = Buffer.from(file.note().serialize()).toString('base64');
  await open(frame, origins);
  await page.evaluate(() => {
    window.payoutWire = [];
    window.addEventListener('message', e => {
      if (e.source === document.querySelector('#partner').contentWindow && e.data?.protocol === 'gotty:payment') {
        window.payoutWire.push({ method: e.data.method, disclosed: 'transaction' in e.data || 'requestId' in e.data });
      }
    });
  });
  await page.getByRole('button', { name: 'Share Miden address' }).click();
  await frame.getByRole('button', { name: 'Connect wallet' }).click();
  await frame.waitForFunction(() => window.connectFailure);
  await begin(frame, 'requestTransaction', raw);
  assert.ok((await frame.evaluate(() => window.claimResult)).error);
  await frame.evaluate(host => parent.postMessage({ fixtureBarrier: 'refused-payout' }, host), origins.host);
  await page.waitForFunction(() => window.lab.ownsBarrier('refused-payout'));
  const wire = await page.evaluate(() => window.payoutWire);
  assert.ok(wire.some(message => message.method === 'connect'));
  assert.ok(wire.every(message => !message.disclosed && ['connect', 'disconnect'].includes(message.method)));
  assert.deepEqual(await frame.evaluate(() => window.payout.reservations), []);
  assert.deepEqual(await page.evaluate(() => window.lab.effects.prompts), []);

  await page.evaluate(() => {
    window.lab.enablePrivateClaims();
    window.lab.grantAgain();
    window.lab.includeFromOtherExecutor();
    window.lab.loseNextResponse();
  });
  await connect(frame);
  await begin(frame, 'requestTransaction', raw);
  await decide(page, 'claim-disclosure', true);
  await decide(page, 'claim', true);
  await page.waitForFunction(() => window.lab.observedOnChain() === 1);
  await page.evaluate(() => window.lab.grantOtherAccount());
  assert.deepEqual(await frame.evaluate(() => window.claimResult), {
    error: { name: 'GottyPaymentStatusError', exported: true, requestId: order, status: 'unknown' },
  });
  // The mock chain reports the same proposal executed under a different transaction hash.
  await open(frame, origins);
  await page.evaluate(() => window.lab.grantAgain());
  await connect(frame);
  await begin(frame, 'requestTransaction', raw);
  assert.deepEqual(await frame.evaluate(() => window.claimResult), {
    error: { name: 'GottyPaymentStatusError', exported: true, requestId: order, status: 'confirmed' },
  });
  assert.deepEqual(await frame.evaluate(() => window.payout.status()), { status: 'confirmed' });
  assert.equal(await page.evaluate(() => window.lab.effects.authorizations.length), 1);
}
