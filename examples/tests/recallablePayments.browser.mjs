import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { browserFixture } from './browserFixture.mjs';

const word = n => '0x' + n.toString(16).padStart(64, '0');
const accountId = '0x' + '1'.repeat(30), recipient = '0x' + '2'.repeat(30), issuer = '0x' + '3'.repeat(30);
const handle = n => ({ version: 1, network: 'testnet', guardianCommitment: word(1), accountId, proposalId: word(n),
  nonce: n, scanFrom: 100, approvalExpiresAt: 143 });
const creation = handle(2), recall = handle(3), noteId = word(4), fundingTx = word(5), recoveryTx = word(6);
const config = { wallet: '0x' + '4'.repeat(40), accountId, recipient, issuer, creation, recall, noteId, fundingTx, recoveryTx };
const record = { format: 'gotty-recallable-payment-v1', operation: creation, noteId };
const funded = { ...record, operation: { ...creation, txId: fundingTx, txExpiresAt: 142 } };
const panel = page => page.locator('details').filter({ has: page.getByText('Recallable USDCx payments', { exact: true }) });
const button = (page, name) => panel(page).getByRole('button', { name, exact: true });
const read = async (page, name) => {
  const download = page.waitForEvent('download');
  await panel(page).getByRole('link', { name, exact: true }).click();
  return JSON.parse(await readFile(await (await download).path(), 'utf8'));
};
const upload = (page, value) => panel(page).getByLabel('Import funding record').setInputFiles({
  name: 'payment.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(value)),
});
async function prepareSend(page) {
  const section = panel(page);
  await section.getByLabel('Recipient Miden address').fill(recipient);
  await section.getByLabel('Amount in USDCx').fill('1.25');
  await section.getByLabel('Absolute reclaim block').fill('150');
  await button(page, 'Review recallable payment').click();
}

test('recallable USDCx payments in the wallet host', async t => {
  const sdk = fileURLToPath(new URL('./operationSelection.sdk.mjs', import.meta.url));
  const { browser, origin } = await browserFixture(t, 'recallablePayments.fixture.jsx', [{ find: /^@gotty\/miden$/, replacement: sdk }]);
  async function profile(test) {
    const context = await browser.newContext();
    test.after(() => context.close());
    return context;
  }
  async function connect(page, selected) {
    await page.evaluate(config => window.openRecallHost(config), selected);
    await page.getByRole('button', { name: 'Connect to Miden' }).click();
    await page.getByText('Recallable USDCx payments', { exact: true }).click();
  }
  async function open(context, selected = config) {
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    await page.route('**/*', route => new URL(route.request().url()).origin === new URL(origin).origin ? route.continue() : route.abort());
    await page.goto(origin);
    await page.waitForFunction(() => typeof window.openRecallHost === 'function');
    await connect(page, selected);
    return page;
  }
  async function saved(context) {
    const page = await open(context);
    await panel(page).getByLabel('Saved funding record').selectOption(creation.proposalId);
    const exported = await read(page, 'Download funding record');
    await page.close();
    return exported;
  }

  await t.test('saves the exact funding locator before prompting and updates it before broadcasting the retained approval', async test => {
    const context = await profile(test), page = await open(context);
    await prepareSend(page);
    await panel(page).getByText('1.250126 USDCx').waitFor();
    await panel(page).getByText('0.000126 USDCx').waitFor();
    await panel(page).getByText(/recipient can still claim after block 150/).waitFor();
    assert.equal(await page.getByRole('button', { name: 'Review transfer', exact: true }).isDisabled(), true);
    assert.deepEqual(await read(page, 'Download funding record'), record);
    await page.evaluate(() => Object.assign(window.payments, { hold: 'before-signature', unknown: true }));
    await button(page, 'Authorize with wallet').click();
    await page.waitForFunction(() => typeof window.payments.release === 'function');
    assert.equal(await page.evaluate(() => window.payments.signatures), 0);
    assert.deepEqual(await saved(context), record);
    await page.evaluate(() => { window.payments.release(); delete window.payments.release; window.payments.hold = 'before-broadcast'; });
    await button(page, 'Resume signed approval').click();
    await page.waitForFunction(() => typeof window.payments.release === 'function');
    assert.deepEqual(await saved(context), funded);
    assert.deepEqual(await page.evaluate(() => [window.payments.created, window.payments.approvals, window.payments.resumes,
      window.payments.signatures, window.payments.broadcasts]), [1, 1, 1, 1, 0]);
    await page.evaluate(() => window.payments.release());
    await panel(page).getByText(/Transaction submitted/).waitFor();
    assert.equal(await page.evaluate(() => window.payments.broadcasts), 1);
    assert.deepEqual(await read(page, 'Download funding record'), funded);

    const otherWallet = await open(context, { ...config, wallet: '0x' + '7'.repeat(40) });
    await prepareSend(otherWallet);
    await button(otherWallet, 'Cancel review').click();
    assert.equal(await panel(otherWallet).getByLabel('Saved funding record').count(), 0);
    const otherAccount = await open(context, { ...config, accountId: '0x' + '8'.repeat(30) });
    await upload(otherAccount, funded);
    await panel(otherAccount).getByRole('alert').filter({ hasText: /for this Miden account/ }).waitFor();
    assert.equal(await panel(otherAccount).getByLabel('Saved funding record').count(), 0);
    assert.equal(await otherAccount.evaluate(() => window.payments.recoveries + window.payments.approvals), 0);
  });

  await t.test('a fresh profile authenticates the original note and confirms a separate sender recovery', async test => {
    const context = await profile(test), page = await open(context);
    await upload(page, { ...funded, amount: '1000000', reclaimAtBlock: 1 });
    await panel(page).getByRole('alert').filter({ hasText: 'Choose a recallable payment funding record' }).waitFor();
    assert.equal(await button(page, 'Review sender recovery').count(), 0);
    await upload(page, { ...funded, noteId: word(33) });
    await button(page, 'Review sender recovery').click();
    await panel(page).getByRole('alert').filter({ hasText: /could not be verified/ }).waitFor();
    await upload(page, funded);
    for (const failure of ['This payment can be recovered from block 150. The observed block is 149.', 'This public note has already been consumed.']) {
      await page.evaluate(reason => { window.payments.failure = reason; }, failure);
      await button(page, 'Review sender recovery').click();
      await panel(page).getByRole('alert').filter({ hasText: failure }).waitFor();
      assert.equal(await button(page, 'Authorize with wallet').count(), 0);
    }
    await page.evaluate(() => { delete window.payments.failure; });
    await button(page, 'Review sender recovery').click();
    await panel(page).getByText(fundingTx, { exact: true }).waitFor();
    await panel(page).getByText(recipient, { exact: true }).waitFor();
    await panel(page).getByText('1.249874 USDCx').waitFor();
    assert.equal(await page.evaluate(() => window.payments.signatures), 0);
    await button(page, 'Authorize with wallet').click();
    await panel(page).getByText(/Transaction submitted/).waitFor();
    assert.deepEqual(await read(page, 'Download funding record'), funded);
    assert.deepEqual(await read(page, 'Download recovery operation handle'), { ...recall, txId: recoveryTx, txExpiresAt: 142 });
    await button(page, 'Check sender recovery status').click();
    await panel(page).getByText(recoveryTx, { exact: true }).waitFor();
    assert.deepEqual(await page.evaluate(() => [window.payments.created, window.payments.approvals, window.payments.signatures]), [0, 1, 1]);
  });

  await t.test('storage failure prevents the wallet prompt and a late preparation cannot reach another wallet', async test => {
    const context = await profile(test), page = await open(context);
    await prepareSend(page);
    await page.evaluate(() => new Promise((resolve, reject) => {
      const upgrade = indexedDB.open('gotty-recallable-payments-testnet', 2);
      upgrade.onsuccess = () => { upgrade.result.close(); resolve(); };
      upgrade.onerror = () => reject(upgrade.error);
    }));
    await button(page, 'Authorize with wallet').click();
    await panel(page).getByRole('alert').filter({ hasText: /could not save/ }).waitFor();
    assert.deepEqual(await read(page, 'Download funding record'), record);
    assert.equal(await page.evaluate(() => window.payments.approvals), 0);
    await button(page, 'Cancel review').click();
    await page.evaluate(() => { window.prior = window.payments; window.prior.hold = 'prepare'; });
    await prepareSend(page);
    await page.waitForFunction(() => typeof window.prior.release === 'function');
    await connect(page, { ...config, wallet: '0x' + '7'.repeat(40) });
    await page.evaluate(() => window.prior.release());
    await button(page, 'Review recallable payment').waitFor();
    assert.equal(await panel(page).getByRole('link', { name: 'Download funding record' }).count(), 0);
    assert.equal(await button(page, 'Authorize with wallet').count(), 0);
    assert.equal(await page.evaluate(() => window.payments.approvals + window.prior.approvals), 0);
  });
});
