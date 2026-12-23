import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { browserFixture } from './browserFixture.mjs';

const word = n => '0x' + n.toString(16).padStart(64, '0');
const wallet = '0x' + '1'.repeat(40);
const accountId = '0x' + '2'.repeat(30);
const operation = n => ({ version: 1, network: 'testnet', accountId, guardianCommitment: word(1), nonce: n, proposalId: word(n),
  scanFrom: 89, approvalExpiresAt: 130, txId: word(n + 100), txExpiresAt: 129 });
const first = operation(2), imported = operation(3);
function makerBackup(creation) {
  const asset = { faucetId: accountId, amount: '2' };
  return { format: 'gotty-private-swap-maker-v1', makerId: accountId, proposalId: creation.proposalId,
    noteId: word(8), offer: asset, request: asset, offerFile: 'AQID', returnFile: 'BAUG', operation: creation };
}
const upload = (page, label, value) => page.getByLabel(label).setInputFiles({
  name: 'original.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(value)),
});
async function download(link) {
  await link.waitFor();
  const wait = link.page().waitForEvent('download');
  await link.click();
  return JSON.parse(await readFile(await (await wait).path(), 'utf8'));
}

test('operation selection and portable originals in Chromium', async t => {
  const sdkFixture = fileURLToPath(new URL('./operationSelection.sdk.mjs', import.meta.url));
  const { browser, origin } = await browserFixture(t, 'operationSelection.fixture.jsx', [{ find: /^@gotty\/miden$/, replacement: sdkFixture }],
    { 'import.meta.env.VITE_CHECKOUT_ORIGIN': JSON.stringify('http://localhost:5174') });
  async function open(test, mode, swap, history) {
    const context = await browser.newContext();
    const page = await context.newPage();
    test.after(() => page.context().close());
    page.setDefaultTimeout(5000);
    await page.route('**/*', route => new URL(route.request().url()).origin === new URL(origin).origin ? route.continue() : route.abort());
    await page.goto(origin);
    await page.waitForFunction(() => typeof window.openOperationHost === 'function');
    await page.evaluate(properties => window.openOperationHost(properties), { mode, wallet, original: first, swap, payment: imported, history });
    return page;
  }

  await t.test('refocusing the demo checks just the open operation among thirty exact receipts', async test => {
    const page = await open(test, 'history', undefined, Array.from({ length: 30 }, (_, i) => operation(i + 10)));
    await page.getByRole('link', { name: 'View transaction' }).nth(29).waitFor();
    assert.equal(await page.evaluate(() => window.selection.journalReads), 31);
    await page.evaluate(() => { window.selection.settled = true; window.dispatchEvent(new Event('focus')); });
    await page.getByRole('link', { name: 'View transaction' }).nth(30).waitFor();
    assert.deepEqual(await page.evaluate(() => [window.selection.journalReads, window.selection.lastStatus]), [32, first]);
  });

  for (const mode of ['dashboard', 'wallet']) {
    await t.test(mode + ' keeps the balance through a history outage and explains incomplete searches', async test => {
      const page = await open(test, mode);
      const demo = mode === 'dashboard';
      if (!demo) await page.getByRole('button', { name: 'Connect to Miden' }).click();
      const refresh = page.getByRole('button', { name: demo ? 'Refresh' : 'Check status', exact: true });
      const empty = page.getByText(demo ? 'No transactions yet.' : 'No recent payments.', { exact: true });
      const outage = page.getByRole('status').filter({ hasText: 'Payment history is temporarily unavailable.' });
      for (const [error, cause] of [
        ['missing_notes', 'did not return every listed note'],
        ['search_failed', 'search for earlier payments was interrupted'],
        ['import_failed', 'could not import some earlier payments'],
      ]) {
        await page.evaluate(recoveryError => Object.assign(window.selection, { balance: 5000n, historyUnavailable: true, recoveryError }), error);
        await refresh.click();
        await page.getByRole('status').filter({ hasText: cause }).waitFor();
        await outage.waitFor();
        assert.equal(await empty.count(), 0);
        await page.getByText(demo ? '5000 base units' : '0.005 USDCx', { exact: true }).waitFor();
      }
      await page.evaluate(() => { window.selection.historyUnavailable = window.selection.recoveryError = undefined; });
      await refresh.click();
      await outage.waitFor({ state: 'detached' });
      if (!demo) await page.getByText('Recent confirmed USDCx payments').click();
      await empty.waitFor();
      assert.equal(await page.getByText('Some notes may still be missing.').count(), 0);
      assert.equal(await page.evaluate(() => window.selection.requests), 0);
    });
  }

  await t.test('the wallet host explains preparation failure locally and refreshes the balance on checkout close', async test => {
    const page = await open(test, 'wallet');
    const merchant = 'http://localhost:5174/checkout/';
    await page.route(merchant, route => route.fulfill({ contentType: 'text/html', body: '<main></main>' }));
    await page.getByRole('button', { name: 'Connect to Miden' }).click();
    await page.getByText('0.00 USDCx', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Open merchant checkout' }).click();
    await page.getByRole('button', { name: 'Share Miden address' }).click();
    await page.evaluate(() => { window.selection.prepareFailed = true; window.selection.balance = 5000n; });
    const frame = page.frame({ url: merchant });
    await frame.evaluate(({ accountId, host }) => {
      const base = { type: 'request', protocol: 'gotty:payment', version: 1, nonce: crypto.randomUUID() };
      const send = request => parent.postMessage({ ...base, messageId: crypto.randomUUID(), ...request }, host);
      window.addEventListener('message', ({ data }) => {
        if (data.method === 'connect') {
          const asset = '0x4cbdcaffe75f0a317482224dae6436';
          send({ method: 'requestPayment', requestId: 'original', transaction: { type: 'send', payload: {
            senderAddress: accountId, recipientAddress: asset, faucetId: asset, amount: 1000, noteType: 'public',
          } } });
        } else window.outcome = data;
      });
      send({ method: 'connect' });
    }, { accountId, host: new URL(origin).origin });
    await page.getByRole('button', { name: 'Review checkout request' }).click();
    await page.getByRole('alert').filter({ hasText: 'Insufficient funds for this payment.' }).waitFor();
    await frame.waitForFunction(() => window.outcome?.code === 'unavailable');
    assert.doesNotMatch(JSON.stringify(await frame.evaluate(() => window.outcome)), /Insufficient funds/);
    await page.getByRole('button', { name: 'Close checkout' }).click();
    await page.getByText('0.005 USDCx', { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => window.selection.requests), 0);
  });

  await t.test('an unresolved claim past its approval window points to recovery without another signature', async test => {
    const page = await open(test, 'pending');
    const claim = page.getByRole('button', { name: 'Claim', exact: true });
    const pending = page.locator('main.dashboard').getByRole('status');
    await page.getByRole('button', { name: 'Select for candidate recovery' }).waitFor();
    assert.equal(await claim.isDisabled(), true);
    assert.match(await pending.innerText(), /Approval deadline.*130/);
    assert.doesNotMatch(await pending.innerText(), /window closed|expired/i);
    const reads = await page.evaluate(() => window.selection.journalReads);
    await page.evaluate(() => window.showHeight(131, true, 2));
    await pending.filter({ hasText: 'Last synced block 131' }).waitFor();
    assert.doesNotMatch(await pending.innerText(), /window closed|deadline/i);
    await page.evaluate(() => window.showHeight(131));
    await pending.filter({ hasText: 'approval window closed at block 130' }).waitFor();
    assert.match(await pending.innerText(), /unconfirmed/i);
    assert.equal(await claim.isDisabled(), true);
    assert.equal(await page.evaluate(() => window.selection.journalReads), reads);
    await pending.getByRole('link', { name: 'Review saved operations' }).click();
    await page.getByRole('button', { name: 'Select for candidate recovery' }).click();
    const inspect = page.getByRole('button', { name: 'Inspect candidate', exact: true });
    await inspect.waitFor();
    assert.equal(await page.evaluate(() => window.selection.inspections + window.selection.requests), 0);
    await inspect.click();
    const request = page.getByRole('button', { name: 'Request abandonment with owner wallet' });
    await request.waitFor();
    assert.equal(await request.isDisabled(), true);
    await page.getByRole('checkbox', { name: /retain or discard dependent/ }).check();
    assert.equal(await request.isEnabled(), true);
    assert.equal(await page.evaluate(() => window.selection.requests), 0);
    const beforeSettlement = await page.evaluate(() => window.selection.journalReads);
    // The journal confirms before the account snapshot advances its nonce.
    await page.evaluate(() => window.showHeight(132, false));
    await pending.waitFor({ state: 'detached' });
    await page.waitForFunction(before => window.selection.journalReads > before, beforeSettlement);
    await page.getByRole('listitem').filter({ hasText: 'Confirmed' }).getByRole('link', { name: 'View transaction' }).waitFor();
    assert.equal(await page.getByText(/Approval window closed\. Select this operation/).count(), 0);
    assert.equal(await claim.isEnabled(), true);
    assert.equal(await request.count(), 0);
    await inspect.waitFor();
    assert.deepEqual(await download(page.getByRole('link', { name: 'Download original operation handle' })), first);
    assert.equal(await page.evaluate(() => window.selection.requests), 0);
  });

  await t.test('a journal replacement retires retained evidence before the next snapshot', async test => {
    const page = await open(test, 'pending');
    await page.evaluate(() => { window.selection.retained = true; window.showHeight(131); });
    await page.getByRole('button', { name: 'Select for candidate recovery' }).click();
    const inspect = page.getByRole('button', { name: 'Inspect candidate', exact: true });
    await inspect.click();
    const retained = page.getByText(/Guardian retained the candidate/);
    await retained.waitFor();
    await page.evaluate(() => { window.selection.replaced = true; window.dispatchEvent(new Event('focus')); });
    await page.getByRole('listitem').filter({ hasText: 'Replaced' }).waitFor();
    assert.equal(await retained.count(), 0);
    const recheck = page.getByRole('status').filter({ hasText: 'Check the candidate again' });
    await recheck.waitFor();
    assert.equal(await page.evaluate(() => window.selection.inspections), 1);
    await inspect.click();
    await page.getByText(/replaced the selected proposal/).waitFor();
    assert.equal(await recheck.count(), 0);
    assert.equal(await page.evaluate(() => window.selection.requests), 0);
  });

  await t.test('a late inspection cannot restore consent for a nonce that just settled', async test => {
    const page = await open(test, 'pending');
    await page.getByRole('button', { name: 'Select for candidate recovery' }).click();
    await page.evaluate(() => { window.selection.hold = true; });
    await page.getByRole('button', { name: 'Inspect candidate', exact: true }).click();
    await page.waitForFunction(() => typeof window.selection.finish === 'function');
    await page.evaluate(() => window.showHeight(132, true, 2));
    await page.getByText(/Last synced block 132/).waitFor();
    await page.evaluate(() => window.selection.finish());
    await page.getByRole('status').filter({ hasText: 'Check the candidate again' }).waitFor();
    assert.equal(await page.getByRole('checkbox', { name: /retain or discard dependent/ }).count(), 0);
    assert.equal(await page.evaluate(() => window.selection.requests), 0);
  });

  for (const [nonce, retire] of [[1, true], [2, true], [3, false]]) {
    await t.test(`a confirmed journal entry at nonce 2 ${retire ? 'retires' : 'keeps'} consent for an import at nonce ${nonce}`, async test => {
      const page = await open(test, 'journal');
      const handle = { ...imported, nonce };
      await page.getByRole('button', { name: 'Select for candidate recovery' }).click();
      await upload(page, 'Operation handle or candidate checkpoint', handle);
      await page.getByRole('button', { name: 'Inspect candidate', exact: true }).click();
      const accepted = page.getByRole('checkbox', { name: /retain or discard dependent/ });
      await accepted.check();
      await page.evaluate(() => { window.selection.settled = true; window.dispatchEvent(new Event('focus')); });
      await page.getByRole('listitem').filter({ hasText: 'Confirmed' }).waitFor();
      if (retire) {
        await page.getByRole('status').filter({ hasText: 'Check the candidate again' }).waitFor();
        assert.equal(await accepted.count(), 0);
        assert.equal(await page.getByRole('button', { name: 'Request abandonment with owner wallet' }).count(), 0);
      } else assert.equal(await accepted.isChecked(), true);
      assert.deepEqual(await download(page.getByRole('link', { name: 'Download original operation handle' })), handle);
      assert.deepEqual(await page.evaluate(() => [window.selection.inspections, window.selection.requests]), [1, 0]);
    });
  }

  await t.test('unsigned reviews close at the signing deadline while saved approvals keep their identity', async test => {
    const page = await open(test, 'review');
    const dialog = page.getByRole('dialog', { name: 'Claim note' });
    const actions = dialog.locator('.modal-actions');
    const authorize = actions.getByRole('button', { name: 'Authorize with wallet' });
    await authorize.waitFor();
    await page.getByText('Remote prover', { exact: true }).waitFor();
    await page.getByText('Block 130', { exact: true }).waitFor();
    assert.equal(await authorize.isEnabled(), true);
    await page.evaluate(() => window.showReview(130));
    const alert = dialog.getByRole('alert').filter({ hasText: 'approval window has closed' });
    await alert.waitFor();
    assert.match(await alert.innerText(), /Cancel and open a fresh review/);
    assert.equal(await authorize.isDisabled(), true);
    assert.equal(await actions.getByRole('button', { name: 'Cancel', exact: true }).isEnabled(), true);
    await page.evaluate(() => window.showReview(129, true));
    const resume = actions.getByRole('button', { name: 'Resume signed approval' });
    await resume.waitFor();
    assert.equal(await resume.isEnabled(), true);
    assert.equal(await page.getByRole('alert').count(), 0);
    await page.evaluate(() => window.showReview(131, true));
    await page.getByRole('alert').filter({ hasText: 'Check saved operations' }).waitFor();
    assert.equal(await resume.isDisabled(), true);
    await page.getByText(first.proposalId, { exact: true }).waitFor();
    await actions.getByRole('button', { name: 'Close', exact: true }).click();
    await dialog.waitFor({ state: 'detached' });
    assert.equal(await page.evaluate(() => window.selection.requests), 0);
  });

  async function reviewTransfer(page) {
    const send = page.locator('section').filter({ has: page.getByRole('heading', { name: 'Send USDCx', exact: true }) });
    await send.getByLabel('Recipient Miden address').fill(accountId);
    await send.getByLabel('Amount in USDCx').fill('0.01');
    await send.getByRole('button', { name: 'Review transfer' }).click();
    const review = page.getByRole('region', { name: 'Review public transfer' });
    await review.waitFor();
    return { send, review };
  }

  const unconfirmed = 'We couldn’t confirm the result. The wallet request may have been declined or interrupted.';

  for (const mode of ['wallet-submitted', 'wallet-claim']) {
    await t.test(mode + ' restores the enriched operation across tabs and reload without a second approval', async test => {
      const page = await open(test, mode);
      await page.getByRole('button', { name: 'Connect to Miden' }).click();
      if (mode === 'wallet-claim') await page.getByRole('button', { name: 'Review claim', exact: true }).click();
      else await reviewTransfer(page);
      await page.getByRole('button', { name: 'Authorize with wallet' }).click();
      await page.getByText('Submission interrupted').waitFor();
      assert.deepEqual(await page.evaluate(() => [window.selection.requests, window.selection.broadcast]), [1, true]);
      async function reconnect(tab, address = wallet) {
        await tab.goto(origin);
        await tab.evaluate(properties => window.openOperationHost(properties), { mode, wallet: address, original: first, payment: imported });
        await tab.getByRole('button', { name: 'Connect to Miden' }).click();
        await tab.getByText('Track saved transfers and claims').click();
      }
      const second = await page.context().newPage();
      await second.route('**/*', route => new URL(route.request().url()).origin === new URL(origin).origin ? route.continue() : route.abort());
      await reconnect(second, '0x' + '3'.repeat(40));
      const link = tab => tab.getByRole('link', { name: 'Download transfer or claim handle' });
      assert.equal(await link(second).count(), 0);
      await reconnect(second);
      assert.deepEqual(await download(link(second)), imported);
      const { txId, txExpiresAt, ...approval } = imported;
      await second.evaluate(original => window.recordFixtureOperation(original), approval);
      assert.deepEqual(await download(link(second)), imported);
      await reconnect(page);
      assert.deepEqual(await download(link(page)), imported);
      const check = page.getByRole('button', { name: 'Check saved operation' });
      await page.evaluate(() => Object.assign(window.selection, { settled: true, block: 130 }));
      await check.click();
      await page.getByRole('status').filter({ hasText: 'confirmed by Guardian.' }).waitFor();
      await page.evaluate(() => { window.selection.block = 128; });
      await check.click();
      const included = page.getByRole('status').filter({ hasText: 'included in block 128.' });
      await included.waitFor();
      assert.equal(await included.getByRole('link').getAttribute('href'), 'https://testnet.midenscan.com/tx/' + imported.txId);
      assert.deepEqual(await page.evaluate(() => [window.selection.requests, window.selection.lastStatus]), [0, imported]);
    });
  }

  for (const failedWrite of [1, 2]) {
    await t.test('a failed transfer checkpoint stops the operation at write ' + failedWrite, async test => {
      const page = await open(test, 'wallet-submitted');
      await page.getByRole('button', { name: 'Connect to Miden' }).click();
      const { review } = await reviewTransfer(page);
      await page.evaluate(stop => {
        const put = IDBObjectStore.prototype.put;
        let writes = 0;
        IDBObjectStore.prototype.put = function (...args) {
          if (this.name === 'transfers' && ++writes === stop) throw new DOMException('Full', 'QuotaExceededError');
          return put.apply(this, args);
        };
      }, failedWrite);
      await review.getByRole('button', { name: 'Authorize with wallet' }).click();
      await page.getByRole('alert').filter({ hasText: failedWrite === 1 ? 'Stopped before requesting approval' : 'Stopped before broadcast' }).waitFor();
      assert.deepEqual(await page.evaluate(() => [window.selection.requests, Boolean(window.selection.broadcast)]), [failedWrite - 1, false]);
      if (failedWrite === 2) {
        const { txId, txExpiresAt, ...approval } = imported;
        await page.getByText('Track saved transfers and claims').click();
        assert.deepEqual(await download(page.getByRole('link', { name: 'Download transfer or claim handle' })), approval);
      }
    });
  }
  for (const [response, expected] of [
    ['unknown', unconfirmed],
    ['rejected', 'Wallet request canceled.'],
  ]) await t.test('the wallet distinguishes a response of ' + response + ' and waits for a successful status check', async test => {
    const page = await open(test, 'wallet-' + response);
    await page.getByRole('button', { name: 'Connect to Miden' }).click();
    const confirmation = page.getByRole('status').filter({ hasText: 'Confirmed in block' });
    await confirmation.filter({ hasText: 'Confirmed in block 89.' }).waitFor();
    const { send, review } = await reviewTransfer(page);
    await review.getByRole('button', { name: 'Authorize with wallet' }).click();
    await review.waitFor({ state: 'detached' });
    const alert = page.getByRole('alert');
    assert.equal(await alert.innerText(), expected);
    const warning = page.getByText('Check the transaction status before making another payment.');
    await warning.waitFor();
    const retry = send.getByRole('button', { name: 'Review transfer' });
    await page.getByText('Recallable USDCx payments', { exact: true }).click();
    const checkout = page.getByRole('button', { name: 'Open merchant checkout' });
    const recallable = page.getByRole('button', { name: 'Review recallable payment' });
    const paymentLocks = () => Promise.all([retry, checkout, recallable].map(button => button.isDisabled()));
    assert.deepEqual(await paymentLocks(), [true, true, true]);
    assert.equal(await page.getByLabel('Import funding record').isEnabled(), true);
    assert.equal(await page.getByText('private fixture detail').count(), 0);
    assert.deepEqual(await page.evaluate(() => [window.selection.cancelledProposal, window.selection.requests]), [imported.proposalId, 1]);
    const check = page.getByRole('button', { name: 'Check status', exact: true });
    await page.evaluate(() => { window.selection.refreshFailed = true; });
    await check.click();
    await alert.filter({ hasText: 'Status unavailable' }).waitFor();
    assert.deepEqual(await paymentLocks(), [true, true, true]);
    await page.evaluate(() => { window.selection.refreshFailed = false; });
    await check.click();
    await warning.waitFor({ state: 'detached' });
    // The last account receipt belongs to the previous payment, not this request.
    await page.getByText(/is unresolved/).filter({ hasText: imported.proposalId }).waitFor();
    const { txId, txExpiresAt, ...approval } = imported;
    assert.deepEqual(await page.evaluate(() => window.selection.lastStatus), approval);
    assert.equal(await confirmation.count(), 0);
    assert.equal(await page.getByRole('link', { name: 'View transaction' }).count(), 0);
    assert.equal(await alert.count(), 0);
    assert.deepEqual(await paymentLocks(), [false, false, false]);
    await reviewTransfer(page);
    assert.equal(await page.evaluate(() => window.selection.requests), 1);
  });

  await t.test('a fresh status read recovers an interrupted claim even when the account receipt belongs to another order', async test => {
    const page = await open(test, 'wallet-claim');
    await page.getByRole('button', { name: 'Connect to Miden' }).click();
    await page.getByRole('button', { name: 'Review claim', exact: true }).click();
    await page.getByRole('button', { name: 'Authorize with wallet' }).click();
    await page.getByText('Submission interrupted').waitFor();
    const check = page.getByRole('button', { name: 'Check status', exact: true });
    await check.click();
    const unresolved = page.getByRole('status').filter({ hasText: /is unresolved/ }).filter({ hasText: imported.proposalId });
    await unresolved.waitFor();
    assert.equal(await page.getByRole('link', { name: 'View transaction' }).count(), 0);
    // A separate checkout can settle while the previous claim still needs reconciliation.
    await page.route('http://localhost:5174/checkout/', route => route.fulfill({ contentType: 'text/html', body: '<main></main>' }));
    await page.getByRole('button', { name: 'Open merchant checkout' }).click();
    const other = operation(4);
    await page.evaluate(({ proposalId, txId }) => { window.selection.checkoutReceipt = { proposalId, txId, block: 124 }; }, other);
    await page.getByRole('button', { name: 'Close checkout' }).click();
    const checkout = page.getByRole('status').filter({ hasText: 'Confirmed in block 124.' });
    await checkout.waitFor();
    assert.equal(await checkout.getByRole('link').getAttribute('href'), 'https://testnet.midenscan.com/tx/' + other.txId);
    assert.equal(await unresolved.isVisible(), true);
    await page.evaluate(() => { window.selection.expired = true; window.selection.settled = true; });
    await check.click();
    const receipt = page.getByRole('status').filter({ hasText: 'Confirmed in block 128.' });
    await receipt.waitFor();
    assert.equal(await unresolved.count(), 0);
    assert.equal(await page.getByText('Transaction expired.').count(), 0);
    assert.equal(await receipt.getByRole('link').getAttribute('href'), 'https://testnet.midenscan.com/tx/' + imported.txId);
    assert.deepEqual(await page.evaluate(() => [window.selection.lastStatus, window.selection.requests]), [imported, 1]);
  });

  await t.test('a failed transaction lookup keeps new payments blocked until the saved receipt resolves', async test => {
    const page = await open(test, 'wallet-submitted');
    await page.getByRole('button', { name: 'Connect to Miden' }).click();
    const { send, review } = await reviewTransfer(page);
    await review.getByRole('button', { name: 'Authorize with wallet' }).click();
    await page.getByText('Submission interrupted').waitFor();
    const check = page.getByRole('button', { name: 'Check status', exact: true });
    const checkout = page.getByRole('button', { name: 'Open merchant checkout' });
    await page.getByText('Recallable USDCx payments', { exact: true }).click();
    const synced = page.getByText(/^Last synced Miden block/);
    assert.equal(await synced.innerText(), 'Last synced Miden block 90.');
    const recallable = page.getByRole('button', { name: 'Review recallable payment' });
    // Account refresh reconciles a pending submission before it has a receipt.
    await page.evaluate(() => Object.assign(window.selection, { pending: true, height: 94 }));
    await check.click();
    await page.getByText(/Account update pending.*Last synced block 94/).waitFor();
    assert.equal(await send.getByRole('button', { name: 'Review transfer' }).isDisabled(), true);
    assert.equal(await recallable.isDisabled(), true);
    assert.equal(await page.getByRole('link', { name: 'View transaction' }).count(), 0);
    assert.equal(await page.evaluate(() => window.selection.journalReads), 0);

    // Once Guardian confirms, a failed lookup must not discard the new account height.
    await page.evaluate(() => Object.assign(window.selection, { pending: false, height: 95, lookupFailed: true }));
    await check.click();
    await page.getByText('Receipt lookup unavailable').waitFor();
    assert.equal(await synced.innerText(), 'Last synced Miden block 95.');
    assert.equal(await checkout.isDisabled(), true);
    assert.equal(await recallable.isDisabled(), true);
    assert.equal(await send.getByRole('button', { name: 'Review transfer' }).isDisabled(), true);
    assert.equal(await page.getByRole('link', { name: 'View transaction' }).count(), 0);
    await page.evaluate(() => Object.assign(window.selection, { height: 129, lookupFailed: false, settled: true }));
    await check.click();
    const confirmed = page.getByRole('status').filter({ hasText: 'Confirmed in block 128.' });
    await confirmed.waitFor();
    assert.equal(await confirmed.getByRole('link').getAttribute('href'), 'https://testnet.midenscan.com/tx/' + imported.txId);
    assert.equal(await checkout.isEnabled(), true);
    assert.equal(await recallable.isEnabled(), true);
    assert.deepEqual(await page.evaluate(() => [window.selection.lastStatus, window.selection.requests]), [imported, 1]);
  });

  for (const signed of [false, true]) {
    const state = signed ? 'signed' : 'unsigned';
    await t.test('the shared wallet checks the ' + state + ' review deadline without an extra signature', async test => {
      const page = await open(test, signed ? 'wallet-signed' : 'wallet');
      await page.getByRole('button', { name: 'Connect to Miden' }).click();
      const { send, review } = await reviewTransfer(page);
      await review.getByText('Remote prover', { exact: true }).waitFor();
      await review.getByText('130', { exact: true }).waitFor();
      const authorize = review.getByRole('button', { name: 'Authorize with wallet' });
      assert.equal(await authorize.isEnabled(), true);
      if (signed) {
        await authorize.click();
        await review.getByRole('button', { name: 'Resume signed approval' }).waitFor();
      }
      await page.evaluate(() => { window.selection.height = 130; });
      await page.getByRole('button', { name: 'Check status', exact: true }).click();
      const alert = review.getByRole('alert').filter({ hasText: /approval window has closed/i });
      await alert.waitFor();
      if (signed) {
        assert.match(await alert.innerText(), /Close the review and check the status of signed proposal/);
        assert.equal(await alert.locator('code').innerText(), imported.proposalId);
      } else {
        assert.match(await alert.innerText(), /Cancel the review and check the account/);
      }
      const active = signed ? review.getByRole('button', { name: 'Resume signed approval' }) : authorize;
      assert.equal(await active.isDisabled(), true);
      await review.getByRole('button', { name: signed ? 'Close' : 'Cancel', exact: true }).click();
      await review.waitFor({ state: 'detached' });
      if (signed) {
        await page.getByText('Check the transaction status before making another payment.').waitFor();
        assert.equal(await send.getByRole('button', { name: 'Review transfer' }).isDisabled(), true);
      } else {
        // Canceling an unsigned preview preserves the original payment's receipt.
        await page.getByRole('status').filter({ hasText: 'Confirmed in block 89.' }).waitFor();
      }
      assert.equal(await page.evaluate(() => window.selection.requests), signed ? 1 : 0);
    });
  }

  async function reviewFill(page) {
    const form = page.getByRole('region', { name: 'Accept a private swap offer' });
    await form.getByLabel('Private SWAP note file').setInputFiles({
      name: 'original.miden', mimeType: 'application/octet-stream', buffer: Buffer.from([1]),
    });
    await form.getByLabel('Original SWAP note ID').fill(word(10));
    await form.getByRole('button', { name: 'Review swap offer' }).click();
    return page.getByRole('region', { name: 'Review swap fill' });
  }

  for (const response of ['unknown', 'rejected']) {
    await t.test('a saved swap keeps its proposal after a wallet response of ' + response, async test => {
      const page = await open(test, 'wallet-' + response);
      await page.getByRole('button', { name: 'Connect to Miden' }).click();
      const review = await reviewFill(page);
      await review.getByRole('button', { name: 'Authorize with wallet' }).click();
      await review.waitFor({ state: 'detached' });
      const { txId, txExpiresAt, ...approval } = imported;
      const rejected = response === 'rejected';
      assert.deepEqual(await page.evaluate(() => window.readFixtureSwap()), rejected ? { ...approval, locallyRejected: true } : approval);
      if (rejected) {
        await page.getByRole('status').filter({ hasText: 'This wallet declined approval.' }).waitFor();
        assert.equal(await page.getByRole('alert').count(), 0);
      } else {
        assert.equal(await page.getByRole('alert').innerText(), unconfirmed);
        assert.equal(await page.getByText('This wallet declined approval.', { exact: false }).count(), 0);
        assert.equal(await page.getByRole('button', { name: 'Review transfer' }).isDisabled(), true);
        for (const [failure, error] of [['refreshFailed', 'Status unavailable'], ['lookupFailed', 'Receipt lookup unavailable']]) {
          await page.evaluate(key => { window.selection[key] = true; }, failure);
          await page.getByRole('button', { name: 'Check status', exact: true }).click();
          await page.getByText(error, { exact: true }).waitFor();
          await page.getByText('Check the transaction status before making another payment.').waitFor();
          assert.equal(await page.getByRole('button', { name: 'Open merchant checkout' }).isDisabled(), true);
          assert.equal(await page.getByRole('button', { name: 'Review transfer' }).isDisabled(), true);
          await page.evaluate(key => { window.selection[key] = false; }, failure);
        }
      }
      await page.getByRole('button', { name: 'Check status', exact: true }).click();
      await page.getByText('Check the transaction status before making another payment.').waitFor({ state: 'detached' });
      await page.getByText('Your last swap fill is pending.').waitFor();
      assert.equal(await page.getByRole('alert').count(), 0);
      assert.equal(await page.getByRole('button', { name: 'Open merchant checkout' }).isEnabled(), true);
      assert.equal(await page.getByRole('button', { name: 'Review transfer' }).isEnabled(), true);
      assert.deepEqual(await page.evaluate(() => [window.selection.lastStatus, window.selection.requests]), [approval, 1]);
      assert.equal(await page.getByRole('link', { name: 'View transaction' }).count(), 0);
    });
  }

  async function reviewRestoredOffer(page) {
    const { txId, txExpiresAt, ...approval } = imported;
    await upload(page, 'Maker recovery file', makerBackup(approval));
    await page.getByRole('button', { name: 'Restore signed creation' }).click();
    return page.getByRole('region', { name: 'Review private offer creation' });
  }

  for (const restored of [false, true]) {
    const kind = restored ? 'restored swap' : 'signed transfer';
    await t.test('the ' + kind + ' survives worker startup failure and moves to proof recovery after proving starts', async test => {
      const page = await open(test, restored ? 'wallet-restored' : 'wallet-signed');
      await page.getByLabel('Transaction proving').selectOption('local');
      await page.getByRole('button', { name: 'Connect to Miden' }).click();
      const review = restored ? await reviewRestoredOffer(page) : (await reviewTransfer(page)).review;
      if (!restored) await review.getByRole('button', { name: 'Authorize with wallet' }).click();
      const resume = review.getByRole('button', { name: 'Resume signed approval' });
      await resume.click();
      await page.getByRole('alert').filter({ hasText: /Local proving/ }).waitFor();
      const counts = () => page.evaluate(() => {
        const { requests, resumes, cancelledProposal } = window.selection;
        return [requests, resumes, cancelledProposal];
      });
      assert.deepEqual(await counts(), [restored ? 0 : 1, 1, undefined]);
      await resume.click();
      await review.waitFor({ state: 'detached' });
      assert.deepEqual(await counts(), [restored ? 0 : 1, 2, imported.proposalId]);
      await page.getByRole('button', { name: 'Check status', exact: true }).click();
      await page.getByRole('button', { name: 'Retry proof', exact: true }).waitFor();
    });
  }

  async function checkDeadlineOnly(page, review) {
    await review.waitFor();
    const reads = await page.evaluate(() => window.selection.journalReads);
    await page.evaluate(() => { window.selection.height = 131; });
    await page.getByRole('button', { name: 'Check status', exact: true }).click();
    const alert = review.getByRole('alert').filter({ hasText: /approval window has closed/i });
    await alert.waitFor();
    assert.equal(await page.evaluate(() => window.selection.journalReads), reads);
    assert.equal(await page.evaluate(() => window.selection.requests), 0);
    return alert;
  }

  await t.test('a previous swap can settle while a different unsigned review is open', async test => {
    const page = await open(test, 'wallet-signed', first);
    await page.getByRole('button', { name: 'Connect to Miden' }).click();
    const review = await reviewFill(page);
    const authorize = review.getByRole('button', { name: 'Authorize with wallet' });
    await authorize.waitFor();
    await page.evaluate(() => { window.selection.height = 129; window.selection.settled = true; });
    await page.getByRole('button', { name: 'Check status', exact: true }).click();
    const confirmed = page.getByRole('status').filter({ hasText: 'Confirmed in block 128.' });
    await confirmed.waitFor();
    assert.equal(await confirmed.getByRole('link').getAttribute('href'), 'https://testnet.midenscan.com/tx/' + first.txId);
    assert.deepEqual(await page.evaluate(() => window.selection.lastStatus), first);
    assert.equal(await page.evaluate(() => window.selection.requests), 0);
    assert.deepEqual(await download(review.getByRole('link', { name: 'Download reviewed operation handle' })), imported);
    // The first explicit click reaches the fixture signer without a replacement prompt.
    await authorize.click();
    await review.getByRole('button', { name: 'Resume signed approval' }).waitFor();
    assert.equal(await page.evaluate(() => window.selection.requests), 1);
  });

  async function keepSavedSwap(page) {
    const fill = await reviewFill(page);
    await fill.getByRole('button', { name: 'Authorize with wallet' }).click();
    await fill.getByRole('button', { name: 'Keep previous swap' }).click();
    await fill.waitFor({ state: 'detached' });
  }

  await t.test('a pending earlier swap does not hide a confirmed transfer during a new review', async test => {
    const saved = operation(1);
    const page = await open(test, 'wallet', saved);
    await page.getByRole('button', { name: 'Connect to Miden' }).click();
    const check = page.getByRole('button', { name: 'Check status', exact: true });
    await check.waitFor();
    await page.evaluate(handle => window.recordFixtureOperation(handle), first);
    await check.click();
    const confirmed = page.getByRole('status').filter({ hasText: 'Confirmed in block 89.' });
    await confirmed.waitFor();

    await keepSavedSwap(page);
    assert.equal(await confirmed.isVisible(), true);

    const { review } = await reviewTransfer(page);
    await page.evaluate(() => { window.selection.height = 129; });
    await check.click();
    await page.getByText('Your last swap fill is pending.').waitFor();
    assert.deepEqual(await page.evaluate(() => window.selection.lastStatus), saved);
    assert.equal(await confirmed.isVisible(), true);
    assert.equal(await confirmed.getByRole('link').getAttribute('href'), 'https://testnet.midenscan.com/tx/' + first.txId);
    assert.deepEqual(await download(review.getByRole('link', { name: 'Download reviewed operation handle' })), imported);
    assert.equal(await page.evaluate(() => window.selection.requests), 0);

    await review.getByRole('button', { name: 'Cancel', exact: true }).click();
    await review.waitFor({ state: 'detached' });
    assert.equal(await confirmed.isVisible(), true);
    const reads = await page.evaluate(() => window.selection.journalReads);
    await check.click();
    await confirmed.waitFor({ state: 'detached' });
    assert.equal(await page.evaluate(() => window.selection.journalReads), reads + 1);
    assert.deepEqual(await page.evaluate(() => window.selection.lastStatus), saved);
    assert.equal(await page.evaluate(() => window.selection.requests), 0);
  });

  await t.test('a swap receipt is not kept as a separate transfer confirmation', async test => {
    const page = await open(test, 'wallet');
    await page.getByRole('button', { name: 'Connect to Miden' }).click();
    const confirmed = page.getByRole('status').filter({ hasText: 'Confirmed in block 89.' });
    await confirmed.waitFor();
    // The proposal matches, but this saved transaction cannot inherit the old block.
    const saved = { ...first, txId: word(777) };
    await page.evaluate(handle => window.saveFixtureSwap(handle), saved);
    await keepSavedSwap(page);
    const { review } = await reviewTransfer(page);
    assert.equal(await confirmed.isVisible(), true);
    await page.evaluate(() => { window.selection.height = 129; });
    await page.getByRole('button', { name: 'Check status', exact: true }).click();
    await page.getByText('Your last swap fill is pending.').waitFor();
    assert.deepEqual(await page.evaluate(() => window.selection.lastStatus), saved);
    assert.equal(await confirmed.count(), 0);
    assert.equal(await review.isVisible(), true);
    assert.equal(await page.evaluate(() => window.selection.requests), 0);
  });

  await t.test('a swap needs its own transaction ID before showing a block or explorer link', async test => {
    const saved = { ...first, txId: word(777) };
    const page = await open(test, 'wallet', saved);
    await page.getByRole('button', { name: 'Connect to Miden' }).click();
    const { review } = await reviewTransfer(page);
    const check = page.getByRole('button', { name: 'Check status', exact: true });

    // The account reports the same proposal with a different transaction in block 89.
    await check.click();
    const guardian = page.getByRole('status').filter({ hasText: 'Confirmed by Guardian.' });
    await guardian.waitFor();
    assert.equal(await page.getByText('Confirmed in block 89.').count(), 0);
    assert.equal(await page.getByRole('link', { name: 'View transaction' }).count(), 0);
    assert.deepEqual(await page.evaluate(() => window.selection.lastStatus), saved);

    await page.evaluate(() => { window.selection.height = 129; window.selection.settled = true; });
    await check.click();
    const receipt = page.getByRole('status').filter({ hasText: 'Confirmed in block 128.' });
    await receipt.waitFor();
    assert.equal(await receipt.getByRole('link').getAttribute('href'), 'https://testnet.midenscan.com/tx/' + saved.txId);
    assert.equal(await guardian.count(), 0);
    assert.equal(await review.isVisible(), true);
    assert.equal(await page.evaluate(() => window.selection.requests), 0);
  });

  await t.test('a review of the tracked proposal checks the deadline without resolving itself', async test => {
    const { txId, txExpiresAt, ...approval } = imported;
    const page = await open(test, 'wallet', approval);
    await page.getByRole('button', { name: 'Connect to Miden' }).click();
    const review = await reviewFill(page);
    const alert = await checkDeadlineOnly(page, review);
    assert.match(await alert.innerText(), /Cancel the review and check the account/);
    assert.equal(await review.getByRole('button', { name: 'Authorize with wallet' }).isDisabled(), true);
  });

  await t.test('a restored approval only checks its deadline before any replacement decision', async test => {
    const page = await open(test, 'wallet-restored', first);
    await page.getByRole('button', { name: 'Connect to Miden' }).click();
    const review = await reviewRestoredOffer(page);
    const alert = await checkDeadlineOnly(page, review);
    assert.equal(await alert.locator('code').innerText(), imported.proposalId);
    assert.equal(await review.getByRole('button', { name: 'Resume signed approval' }).isDisabled(), true);
    assert.equal(await review.getByRole('button', { name: 'Replace and authorize' }).count(), 0);
  });

  for (const restored of [false, true]) {
    const kind = restored ? 'restored offer' : 'new fill';
    await t.test('checking a replacement deadline keeps the original swap and never authorizes the ' + kind, async test => {
      const page = await open(test, restored ? 'wallet-restored' : 'wallet', first);
      await page.getByRole('button', { name: 'Connect to Miden' }).click();
      let review;
      if (restored) {
        review = await reviewRestoredOffer(page);
        await review.getByRole('status').filter({ hasText: 'Resume to continue' }).waitFor();
        await review.getByRole('button', { name: 'Resume signed approval' }).click();
      } else {
        review = await reviewFill(page);
        await review.getByRole('button', { name: 'Authorize with wallet' }).click();
      }
      const replace = review.getByRole('button', { name: 'Replace and authorize' });
      await replace.waitFor();
      assert.equal(await replace.isEnabled(), true);
      if (restored) {
        const status = review.getByRole('status').filter({ hasText: 'Guardian has the recorded approval' });
        assert.equal(await status.locator('code').innerText(), imported.proposalId);
        assert.doesNotMatch(await status.innerText(), /Resume to continue/);
      }
      const alert = await checkDeadlineOnly(page, review);
      assert.match(await alert.innerText(), /Keep the previous swap and check its status/);
      assert.equal(await replace.isDisabled(), true);
      await review.getByRole('button', { name: 'Keep previous swap' }).click();
      await review.waitFor({ state: 'detached' });
      assert.equal(await page.evaluate(() => window.selection.cancelledProposal), imported.proposalId);
      const reads = await page.evaluate(() => window.selection.journalReads);
      await page.getByRole('button', { name: 'Check status', exact: true }).click();
      await page.getByText('Your last swap fill is pending.').waitFor();
      assert.equal(await page.evaluate(() => window.selection.journalReads), reads + 1);
      assert.deepEqual(await page.evaluate(() => window.selection.lastStatus), first);
      assert.deepEqual(await page.evaluate(() => window.readFixtureSwap()), first);
      assert.equal(await page.evaluate(() => window.selection.requests), 0);
    });
  }

  await t.test('selecting the same journal row retires the imported review and its consent', async test => {
    const page = await open(test, 'journal');
    const choose = page.getByRole('button', { name: 'Select for candidate recovery' });
    const inspect = page.getByRole('button', { name: 'Inspect candidate', exact: true });
    const accepted = page.getByRole('checkbox', { name: /retain or discard dependent/ });
    await choose.click();
    await upload(page, 'Operation handle or candidate checkpoint', imported);
    await inspect.click();
    await accepted.check();
    await choose.click();
    await page.getByText('Selected proposal').filter({ hasText: first.proposalId }).waitFor();
    assert.equal(await accepted.count(), 0);
    assert.equal(await page.evaluate(() => window.selection.inspections), 1);
    assert.deepEqual(await download(page.getByRole('link', { name: 'Download original operation handle' })), first);
    assert.deepEqual(await download(page.getByRole('listitem').getByRole('link', { name: 'Download operation handle' })), first);

    await inspect.click();
    await accepted.check();
    const reads = await page.evaluate(() => window.selection.journalReads);
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await page.waitForFunction(before => window.selection.journalReads > before, reads);
    assert.equal(await accepted.isChecked(), true);

    await page.evaluate(() => { window.selection.hold = true; });
    await upload(page, 'Operation handle or candidate checkpoint', imported);
    await inspect.click();
    await page.waitForFunction(() => typeof window.selection.finish === 'function');
    await choose.click();
    await page.getByText('Selected proposal').filter({ hasText: first.proposalId }).waitFor();
    assert.equal(await page.evaluate(() => { window.selection.finish(); return window.selection.reading.aborted; }), true);
    assert.equal(await accepted.count(), 0);
    assert.equal(await page.evaluate(() => window.selection.requests), 0);
  });

  await t.test('maker files without an approval expiry or with a transaction ID only check status', async test => {
    const submitted = operation(4);
    const { txId, txExpiresAt, ...approval } = submitted;
    const { approvalExpiresAt, ...incomplete } = approval;
    const page = await open(test, 'wallet', { ...approval, swapKind: 'swap-offer' });
    await page.getByRole('button', { name: 'Connect to Miden' }).click();
    const restore = page.getByRole('button', { name: 'Restore signed creation' });
    const status = page.getByRole('button', { name: 'Check creation status' });
    const hint = page.getByText(/maker backup is missing the approval expiry/i);
    for (const handle of [incomplete, submitted]) {
      await upload(page, 'Maker recovery file', makerBackup(handle));
      await status.waitFor();
      assert.equal(await restore.count(), 0);
      assert.equal(await hint.isVisible(), handle === incomplete);
      await status.click();
      await page.getByRole('status').filter({ hasText: /Creation proposal .* is pending/ }).waitFor();
      assert.deepEqual(await page.evaluate(() => window.selection.lastStatus), handle);
      assert.equal(await page.evaluate(() => window.selection.restores), 0);
      await upload(page, 'Maker recovery file', makerBackup(approval));
      await restore.waitFor();
      assert.equal(await status.count(), 0);
      assert.equal(await hint.count(), 0);
    }
    await restore.click();
    await page.getByRole('alert').filter({ hasText: 'Stopped before creation approval' }).waitFor();
    assert.deepEqual(await page.evaluate(() => window.selection.lastRestore), approval);
  });

  await t.test('maker file errors identify the selected backup and clear on replacement', async test => {
    const page = await open(test, 'wallet', first);
    await page.getByRole('button', { name: 'Connect to Miden' }).click();
    const panel = page.getByRole('region', { name: 'Recover a private swap offer' });
    const alert = panel.getByRole('alert');
    const restore = panel.getByRole('button', { name: 'Restore signed creation' });
    const { txId, txExpiresAt, ...approval } = operation(4);
    await upload(page, 'Maker recovery file', { ...makerBackup(approval), makerId: '0x' + '3'.repeat(30) });
    await alert.filter({ hasText: /different Miden account/i }).waitFor();
    assert.equal(await restore.count(), 0);
    await upload(page, 'Maker recovery file', makerBackup({ ...approval, nonce: 0 }));
    await alert.filter({ hasText: /creation record is invalid.*original maker recovery file/i }).waitFor();
    assert.equal(await panel.getByRole('button', { name: 'Check creation status' }).count(), 0);
    assert.equal(await restore.count(), 0);
    await upload(page, 'Maker recovery file', makerBackup(approval));
    await restore.waitFor();
    assert.equal(await alert.count(), 0);
    assert.equal(await page.evaluate(() => window.selection.restores + window.selection.journalReads), 0);
  });

  await t.test('a submitted creation in this tab takes precedence over the older maker backup', async test => {
    const page = await open(test, 'wallet', { ...first, swapKind: 'swap-offer' });
    const { txId, txExpiresAt, ...approval } = first;
    await page.getByRole('button', { name: 'Connect to Miden' }).click();
    await upload(page, 'Maker recovery file', makerBackup(approval));
    await page.getByRole('button', { name: 'Check creation status' }).click();
    await page.getByRole('status').filter({ hasText: /Creation proposal .* is pending/ }).waitFor();
    assert.deepEqual(await page.evaluate(() => window.selection.lastStatus), first);
    assert.equal(await page.evaluate(() => window.selection.restores), 0);
    assert.deepEqual(await download(page.getByRole('link', { name: 'Download swap creation operation handle' })), approval);

    const before = await page.evaluate(() => window.selection.journalReads);
    await upload(page, 'Maker recovery file', makerBackup({ ...first, txId: word(999) }));
    await page.getByRole('button', { name: 'Check creation status' }).click();
    await page.getByRole('alert').filter({ hasText: /conflicts with the saved proposal/i }).waitFor();
    assert.equal(await page.evaluate(() => window.selection.journalReads), before);
    assert.equal(await page.evaluate(() => window.selection.restores), 0);
  });

  await t.test('exports the saved swap, current payment and maker backup without wrapper fields or note files', async test => {
    const page = await open(test, 'wallet', { ...first, locallyRejected: true, swapKind: 'swap-offer' });
    await page.getByRole('button', { name: 'Connect to Miden' }).click();
    await page.getByText('Recover an expired Guardian candidate').click();
    const row = item => page.getByRole('listitem').filter({ hasText: item.proposalId });
    assert.deepEqual(await download(row(first).getByRole('link', { name: 'Download operation handle' })), first);
    const transfer = page.locator('section').filter({ has: page.getByRole('heading', { name: 'Send USDCx', exact: true }) });
    await transfer.getByLabel('Recipient Miden address').fill(accountId);
    await transfer.getByLabel('Amount in USDCx').fill('1');
    await transfer.getByRole('button', { name: 'Review transfer' }).click();
    assert.deepEqual(await download(page.getByRole('link', { name: 'Download reviewed operation handle' })), imported);
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    const { txId, txExpiresAt, ...review } = imported;
    await page.evaluate(async ({ review, updated }) => {
      await window.recordFixtureOperation(review);
      await window.recordFixtureOperation(updated);
      await window.recordFixtureOperation(review);
    }, { review, updated: imported });
    assert.deepEqual(await download(row(imported).getByRole('link', { name: 'Download operation handle' })), imported);
    await row(imported).getByRole('button', { name: 'Select for candidate recovery' }).click();
    assert.deepEqual(await download(page.getByRole('link', { name: 'Download original operation handle' })), imported);
    const creation = operation(4);
    const maker = makerBackup(creation);
    await upload(page, 'Maker recovery file', maker);
    const link = page.getByRole('link', { name: 'Download swap creation operation handle' });
    assert.deepEqual(await download(link), creation);
    await upload(page, 'Maker recovery file', { ...maker, operation: { ...creation, offerFile: 'AQID' } });
    await link.waitFor({ state: 'detached' });
    assert.equal(await page.evaluate(() => window.selection.inspections + window.selection.requests), 0);
  });
});
