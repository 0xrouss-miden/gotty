import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { browserFixture } from './browserFixture.mjs';

const address = '0x' + '12'.repeat(15);
const txId = '0x' + 'ab'.repeat(32);
const recipient = 'mtst1apxtmjhlua0s5vt5sg3ymtnyxclasaf0_qr7qqq9wr6w';

test('merchant checkouts against a simulated host in a separate origin', async t => {
  const host = createServer((_request, response) => response.writeHead(200, { 'Content-Type': 'text/html' }).end('<main></main>'));
  host.listen(0, '127.0.0.1');
  await once(host, 'listening');
  t.after(() => host.close());
  const wallet = 'http://127.0.0.1:' + host.address().port;
  const { browser, origin } = await browserFixture(t, 'checkout', [], {
    'import.meta.env.VITE_CHECKOUT_HOST_ORIGIN': JSON.stringify(wallet),
    'import.meta.env.VITE_CHECKOUT_RECIPIENT': JSON.stringify(recipient),
    'import.meta.env.VITE_CHECKOUT_FAUCET_ID': JSON.stringify('0x4cbdcaffe75f0a317482224dae6436'),
  });
  async function open(test, path, initial, replies) {
    const page = await browser.newPage();
    test.after(() => page.close());
    page.setDefaultTimeout(7500);
    await page.route('**/*', route => {
      const request = new URL(route.request().url());
      return request.origin === wallet || request.origin === new URL(origin).origin ? route.continue() : route.abort();
    });
    await page.goto(wallet);
    await page.evaluate(({ url, address, initial, replies, txId }) => {
      const frame = document.createElement('iframe');
      frame.src = url;
      const orders = window.orders = { writes: [], reads: [], replies };
      window.addEventListener('message', event => {
        const { protocol, version, method, nonce, messageId, requestId, requiredFeatures } = event.data;
        if (event.source !== frame.contentWindow || protocol !== 'gotty:payment' || method === 'disconnect') return;
        const reply = data => event.source.postMessage({ protocol, version, nonce, messageId, method, ...data }, event.origin);
        if (method === 'connect') {
          window.revoke = () => reply({ type: 'event', method: 'disconnect', messageId: crypto.randomUUID() });
          reply({ type: 'result', result: { network: 'testnet', address, ...(requiredFeatures && { features: requiredFeatures }) } });
          return;
        }
        const read = method === 'getPaymentStatus';
        (read ? orders.reads : orders.writes).push(requestId);
        const status = read ? orders.replies.shift() ?? 'pending' : initial;
        if (status === 'busy') reply({ type: 'error', requestId, code: 'busy' });
        else reply({ type: 'result', requestId, result: status === 'included' ? { status, txId, block: 128 } : { status } });
      });
      document.body.append(frame);
    }, { url: origin + path, address, initial, replies, txId });
    const frame = page.frameLocator('iframe');
    const button = name => frame.getByRole('button', { name, exact: true });
    const connect = button('Connect payment host');
    await connect.click();
    return { page, frame, button, connect };
  }

  await t.test('the classic checkout clears the payer on idle revocation and preserves the original request', async test => {
    const { page, frame, button, connect } = await open(test, 'checkout/', 'unknown', ['included']);
    const request = button('Request payment');
    await frame.getByText(address).waitFor();
    await page.evaluate(() => window.revoke());
    await frame.getByText('Disconnected', { exact: true }).waitFor();
    assert.equal(await request.isDisabled(), true);
    assert.equal(await frame.getByText(address).count(), 0);
    await connect.click();
    await request.click();
    await frame.getByText(/no verified result/).waitFor();
    const id = await frame.locator('#request-id').innerText();
    await page.evaluate(() => window.revoke());
    await connect.click();
    await button('Check payment status').click();
    await frame.getByText(txId).waitFor();
    assert.equal(await frame.locator('#request-id').innerText(), id);
    assert.deepEqual(await page.evaluate(() => window.orders), { writes: [id], reads: [id], replies: [] });
  });

  for (const payout of [false, true]) {
    await t.test('the adapter follows a ' + (payout ? 'confirmed payout' : 'pending invoice') + ' through inclusion', async test => {
      const { page, frame, button } = await open(test, payout ? 'adapter-checkout/?mode=payout' : 'adapter-checkout/',
        payout ? 'confirmed' : 'pending', ['busy', 'included']);
      if (payout) {
        await frame.getByLabel('Payout note ID').fill('0x' + 'cd'.repeat(32));
        await frame.getByLabel('Amount in base units').fill('12');
        await frame.getByLabel('Private payout file').setInputFiles({ name: 'note.miden', mimeType: 'application/octet-stream', buffer: Buffer.from([1, 2]) });
        await button('Review payout with wallet').click();
      } else await button('Pay for day pass').click();
      await frame.getByText('Checking this order', { exact: false }).waitFor();
      assert.equal(await button(payout ? 'Check payout status' : 'Check invoice status').isEnabled(), true);
      await frame.getByText(txId, { exact: true }).waitFor();
      await frame.getByText('128', { exact: true }).waitFor();
      const { reads, writes } = await page.evaluate(() => window.orders);
      assert.equal(writes.length, 1);
      assert.deepEqual(reads, [writes[0], writes[0]]);
    });
  }

  await t.test('a terminal reply that contradicts a saved transaction stops polling until a manual check', async test => {
    const { page, frame, button } = await open(test, 'adapter-checkout/', 'included', ['confirmed', 'replaced', 'included']);
    await button('Pay for day pass').click();
    await frame.getByText('Automatic checks stopped.', { exact: false }).waitFor();
    await frame.getByText('Transaction ID saved, awaiting block').waitFor();
    assert.equal(await button('Start another purchase').count(), 0);
    const { reads, writes } = await page.evaluate(() => window.orders);
    assert.equal(writes.length, 1);
    assert.deepEqual(reads, [writes[0], writes[0]]);
    await button('Check invoice status').click();
    await frame.getByText('128', { exact: true }).waitFor();
    assert.deepEqual(await page.evaluate(() => window.orders.reads), [writes[0], writes[0], writes[0]]);
  });

  await t.test('a confirmed proposal survives reconnect and a weaker checkout reply without another approval', async test => {
    const { page, frame, button, connect } = await open(test, 'checkout/', 'confirmed', ['busy', 'unknown', 'included']);
    await button('Request payment').click();
    await frame.getByText(/Payment confirmed by the host/).waitFor();
    await page.waitForFunction(() => window.orders.reads.length === 1);
    await page.evaluate(() => window.revoke());
    await connect.click();
    await button('Check payment status').click();
    await frame.getByText(/latest reply could not verify/).waitFor();
    assert.equal(await button('Resume this request').isVisible(), false);
    await button('Check payment status').click();
    await frame.getByText(txId).waitFor();
    const { reads, writes } = await page.evaluate(() => window.orders);
    assert.equal(writes.length, 1);
    assert.deepEqual(reads, Array(3).fill(writes[0]));
  });

  await t.test('the classic checkout retains an intermediate confirmation across reload and an unknown read', async test => {
    const { page, frame, button, connect } = await open(test, 'checkout/', 'pending', ['confirmed', 'unknown', 'included']);
    await button('Request payment').click();
    await frame.getByText(/Payment confirmed by the host/).waitFor();
    await frame.locator('body').evaluate(() => location.reload());
    await connect.click();
    await button('Check payment status').click();
    await frame.getByText(/latest reply could not verify/).waitFor();
    assert.equal(await button('Resume this request').isVisible(), false);
    await button('Check payment status').click();
    await frame.getByText(txId).waitFor();
    assert.equal(await frame.locator('#block').innerText(), '128');
    const { reads, writes } = await page.evaluate(() => window.orders);
    assert.equal(writes.length, 1);
    assert.deepEqual(reads, Array(3).fill(writes[0]));
  });

  await t.test('a failed confirmation write leaves the exact receipt visible and the original order locked', async test => {
    const { page, frame, button, connect } = await open(test, 'checkout/', 'included', ['unknown']);
    await frame.locator('body').evaluate(() => {
      const save = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key, value) {
        if (key.startsWith('gotty:checkout:') && JSON.parse(value).confirmed) throw new DOMException('Full', 'QuotaExceededError');
        return save.call(this, key, value);
      };
    });
    await button('Request payment').click();
    await frame.getByText(/Could not save this confirmation/).waitFor();
    await frame.getByText(txId).waitFor();
    assert.equal(await frame.locator('#block').innerText(), '128');
    await page.evaluate(() => window.revoke());
    await connect.click();
    await button('Check payment status').click();
    await frame.getByText(/latest reply could not verify/).waitFor();
    assert.equal(await button('Resume this request').isVisible(), false);
    assert.equal(await page.evaluate(() => window.orders.writes.length), 1);
  });

  await t.test('a polled adapter confirmation survives reload, unknown and conflicting terminal replies', async test => {
    const { page, frame, button, connect } = await open(test, 'adapter-checkout/', 'pending', ['confirmed']);
    await button('Pay for day pass').click();
    await frame.getByText('confirmed', { exact: true }).waitFor();
    await page.evaluate(() => window.revoke());
    await connect.waitFor();
    await frame.locator('body').evaluate(() => location.reload());
    await page.evaluate(() => { window.orders.replies = ['unknown', 'replaced']; });
    await connect.click();
    await frame.getByText('Automatic checks stopped.', { exact: false }).waitFor();
    await frame.getByText('confirmed', { exact: true }).waitFor();
    assert.equal(await button('Start another purchase').count(), 0);
    assert.equal(await button('Resume this invoice').count(), 0);
    await page.evaluate(() => { window.orders.replies = ['expired', 'replaced']; });
    await button('Check invoice status').click();
    await page.waitForFunction(() => window.orders.replies.length === 0);
    await frame.getByText('Automatic checks stopped.', { exact: false }).waitFor();
    assert.equal(await button('Start another purchase').count(), 0);
    await page.evaluate(() => { window.orders.replies = ['included']; });
    await button('Check invoice status').click();
    await frame.getByText(txId).waitFor();
    await frame.getByText('128', { exact: true }).waitFor();
    const { reads, writes } = await page.evaluate(() => window.orders);
    assert.equal(writes.length, 1);
    assert.deepEqual([...new Set(reads)], writes);
  });

  await t.test('an unknown invoice requires a manual check and a denial ends that order', async test => {
    const { page, frame, button } = await open(test, 'adapter-checkout/', 'unknown', ['denied']);
    await button('Pay for day pass').click();
    await frame.getByText(/outcome is unverified/).waitFor();
    assert.deepEqual(await page.evaluate(() => window.orders.reads), []);
    await button('Check invoice status').click();
    await frame.getByText('The wallet host declined this request.').waitFor();
    assert.equal(await button('Resume this invoice').count(), 0);
    const { reads, writes } = await page.evaluate(() => window.orders);
    assert.equal(writes.length, 1);
    assert.deepEqual(reads, writes);
  });
});
