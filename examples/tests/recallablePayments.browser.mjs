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
const upload = (page, value, label = 'Import funding record') => panel(page).getByLabel(label).setInputFiles({
  name: 'payment.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(value)),
});
async function prepareSend(page) {
  const section = panel(page);
  await section.getByLabel('Recipient Miden address').fill(recipient);
  await section.getByLabel('Amount in USDCx').fill('1.25');
  await section.getByLabel('Absolute reclaim block').fill('150');
  await button(page, 'Review recallable payment').click();
}

async function authorizeWithProverFailure(page) {
  await page.evaluate(() => { window.payments.failNextProof = true; });
  await button(page, 'Authorize with wallet').click();
  await panel(page).getByRole('alert').filter({ hasText: 'Proving failed after approval.' }).waitFor();
  await page.getByRole('button', { name: 'Check status', exact: true }).click();
  const retry = page.getByRole('button', { name: 'Retry proof', exact: true });
  await retry.waitFor();
  return retry;
}

async function makeJournalUnavailable(page) {
  await page.evaluate(async () => {
    const name = 'gotty-recallable-payments-testnet';
    const current = (await indexedDB.databases()).find(database => database.name === name);
    await new Promise((resolve, reject) => {
      const upgrade = indexedDB.open(name, current.version + 1);
      upgrade.onsuccess = () => { upgrade.result.close(); resolve(); };
      upgrade.onerror = () => reject(upgrade.error);
    });
  });
}

test('recallable USDCx payments in the wallet host', async t => {
  const { browser, origin } = await browserFixture(t, 'recallablePayments.fixture.jsx', [
    { find: /^@gotty\/miden$/, replacement: fileURLToPath(new URL('./recallablePayments.sdk.mjs', import.meta.url)) },
    { find: 'installed-miden-sdk', replacement: fileURLToPath(import.meta.resolve('@gotty/miden')) },
    { find: '@privy-io/react-auth', replacement: fileURLToPath(new URL('./privyWallet.fixture.mjs', import.meta.url)) },
  ]);
  async function profile(test) {
    const context = await browser.newContext();
    test.after(() => context.close());
    return context;
  }
  async function connect(page, selected) {
    await page.evaluate(config => window.openRecallHost(config), selected);
    if (selected.local) await page.getByLabel('Transaction proving').selectOption('local');
    await page.getByRole('button', { name: 'Connect to Miden' }).click();
    await page.getByText('Recallable USDCx payments', { exact: true }).click();
  }
  async function open(context, selected = config, beforeConnect) {
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    await page.route('**/*', route => new URL(route.request().url()).origin === new URL(origin).origin ? route.continue() : route.abort());
    await page.goto(origin);
    await page.waitForFunction(() => typeof window.openRecallHost === 'function');
    if (beforeConnect) await beforeConnect(page);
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

  await t.test('saves the funding locator before signing and updates it before broadcast after a failed local prover startup', async test => {
    const context = await profile(test), page = await open(context, { ...config, local: true });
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
    const reader = await open(context), list = panel(reader).getByLabel('Saved funding record');
    await list.selectOption(creation.proposalId);
    assert.deepEqual(await read(reader, 'Download funding record'), record);
    await page.evaluate(() => {
      window.payments.release(); delete window.payments.release;
      window.payments.failStartup = true; window.payments.hold = 'before-broadcast';
    });
    await button(page, 'Resume signed approval').click();
    await panel(page).getByRole('alert').filter({ hasText: /Local proving/ }).waitFor();
    assert.deepEqual(await read(page, 'Download funding record'), record);
    assert.deepEqual(await page.evaluate(() => [window.payments.resumes, window.payments.signatures, window.payments.broadcasts]), [1, 1, 0]);
    await button(page, 'Resume signed approval').click();
    await page.waitForFunction(() => typeof window.payments.release === 'function');
    assert.deepEqual(await saved(context), funded);
    await list.selectOption('');
    await list.selectOption(creation.proposalId);
    assert.deepEqual(await read(reader, 'Download funding record'), funded);
    assert.deepEqual(await page.evaluate(() => [window.payments.created, window.payments.approvals, window.payments.resumes,
      window.payments.signatures, window.payments.broadcasts]), [1, 1, 2, 1, 0]);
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
    await panel(page).getByRole('status').getByText(recoveryTx, { exact: true }).waitFor();
    assert.deepEqual(await page.evaluate(() => [window.payments.created, window.payments.approvals, window.payments.signatures]), [0, 1, 1]);
  });

  await t.test('storage failure prevents the wallet prompt and a late preparation cannot reach another wallet', async test => {
    const context = await profile(test), page = await open(context);
    await prepareSend(page);
    await makeJournalUnavailable(page);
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

  await t.test('failure to checkpoint a signed recovery stops before broadcast', async test => {
    const page = await open(await profile(test));
    await upload(page, funded);
    await button(page, 'Review sender recovery').click();
    await page.evaluate(() => { window.payments.hold = 'before-signature'; });
    await button(page, 'Authorize with wallet').click();
    await page.waitForFunction(() => typeof window.payments.release === 'function');
    await makeJournalUnavailable(page);
    await page.evaluate(() => window.payments.release());
    await panel(page).getByRole('alert').first().waitFor();
    assert.deepEqual(await page.evaluate(() => [window.payments.signatures, window.payments.broadcasts]), [1, 0]);
    assert.deepEqual(await read(page, 'Download funding record'), funded);
  });

  for (const kind of ['funding record', 'operation handle']) {
    await t.test(`retrying proof updates the original journal while a different ${kind} and receipt stay selected`, async test => {
      const context = await profile(test), page = await open(context);
      await prepareSend(page);
      const retry = await authorizeWithProverFailure(page);
      assert.deepEqual(await saved(context), record);

      const other = { ...handle(11), txId: word(12), txExpiresAt: 142 };
      const otherRecord = { ...record, operation: other, noteId: word(13) };
      await upload(page, kind === 'funding record' ? otherRecord : other, `Import ${kind}`);
      await panel(page).getByText(other.proposalId, { exact: true }).waitFor();
      await button(page, 'Check operation status').click();
      const receipt = panel(page).getByRole('status').filter({ hasText: /included.*block 140/ });
      await receipt.getByText(other.txId, { exact: true }).waitFor();

      await retry.click();
      await page.waitForFunction(() => window.payments.broadcasts === 1);
      assert.deepEqual(await saved(context), funded, 'retry persisted the transaction under the original funding proposal');
      await receipt.getByText(other.proposalId, { exact: true }).waitFor();
      await receipt.getByText(other.txId, { exact: true }).waitFor();
      if (kind === 'funding record') {
        assert.deepEqual(await read(page, 'Download funding record'), otherRecord);
      } else {
        assert.equal(await panel(page).getByRole('link', { name: 'Download funding record' }).count(), 0, 'a standalone handle must not acquire the retried funding note');
        assert.equal(await button(page, 'Review sender recovery').count(), 0);
      }
      assert.deepEqual(await read(page, 'Download selected operation handle'), other);
      assert.equal(await panel(page).getByLabel('Saved funding record').inputValue(), '');
      assert.deepEqual(await page.evaluate(() => [window.payments.approvals, window.payments.signatures]), [1, 1]);
    });
  }

  await t.test('retrying a sender recovery keeps the funding transaction imported after approval', async test => {
    const page = await open(await profile(test));
    await upload(page, record);
    await button(page, 'Review sender recovery').click();
    assert.deepEqual(await read(page, 'Download funding record'), record);
    const retry = await authorizeWithProverFailure(page);

    await upload(page, funded);
    await button(page, 'Check operation status').click();
    const receipt = panel(page).getByRole('status').getByText(fundingTx, { exact: true });
    await receipt.waitFor();
    assert.deepEqual(await read(page, 'Download funding record'), funded);
    await retry.click();
    await page.waitForFunction(() => window.payments.broadcasts === 1);
    assert.deepEqual(await read(page, 'Download funding record'), funded, 'retry must preserve the imported funding transaction');
    assert.deepEqual(await read(page, 'Download selected operation handle'), funded.operation);
    await receipt.waitFor();
    assert.deepEqual(await page.evaluate(() => [window.payments.recoveries, window.payments.approvals, window.payments.signatures]), [1, 1, 1]);

    await page.reload();
    await connect(page, config);
    await panel(page).getByLabel('Saved funding record').selectOption(creation.proposalId);
    assert.deepEqual(await read(page, 'Download recovery operation handle'), { ...recall, txId: recoveryTx, txExpiresAt: 142 });
  });

  await t.test('Privy checks access before opening even a session that needs no signatures', async test => {
    const page = await (await profile(test)).newPage();
    await page.goto(origin);
    await page.evaluate(options => { window.openRecallHost(options); window.payments.deselected = true; }, { ...config, privy: true });
    await page.getByRole('button', { name: 'Connect to Miden' }).click();
    await page.waitForFunction(() => window.payments.connections || document.querySelector('[role="alert"]'), null, { timeout: 5000 });
    assert.equal(await page.evaluate(() => window.payments.connections), 0);
    assert.match(await page.getByRole('alert').textContent(), /changed or disconnected/);
  });

  for (const [phase, code] of [['before', 4001], ['after', 4001], ['after', 4100], ['before', 4900]]) {
    await t.test(`Privy handles account read error ${code} ${phase} the prompt`, async test => {
      const page = await open(await profile(test), { ...config, privy: true });
      await prepareSend(page);
      await page.evaluate(([phase, code]) => {
        window.payments[phase === 'before' ? 'readFailure' : 'afterPrompt'] = code;
      }, [phase, code]);
      await button(page, 'Authorize with wallet').click();
      const alert = page.getByRole('alert').first();
      await alert.waitFor();
      assert.match(await alert.textContent(), code === 4001 ? /Could not read the connected/ : /changed or disconnected/);
      assert.deepEqual(await page.evaluate(() => [window.payments.prompts, window.payments.broadcasts]), [Number(phase === 'after'), 0]);
      assert.equal(await page.getByRole('button', { name: 'Connect to Miden' }).count(), Number(code !== 4001));
    });
  }

  await t.test('Privy checks the recovery block again after its account lookup and before the wallet prompt', async test => {
    for (const tip of [149, 150]) {
      const page = await open(await profile(test), { ...config, privy: true });
      await prepareSend(page);
      await page.evaluate(() => { window.payments.tip = 149; window.payments.holdAccounts = true; });
      await button(page, 'Authorize with wallet').click();
      await page.waitForFunction(() => typeof window.payments.releaseAccounts === 'function');
      assert.equal(await page.evaluate(() => window.payments.prompts), 0);
      await page.evaluate(height => { window.payments.tip = height; window.payments.releaseAccounts(); }, tip);
      const error = panel(page).getByRole('alert');
      await error.waitFor();
      assert.equal(await page.evaluate(() => window.payments.prompts), tip < 150 ? 1 : 0, `wallet prompts at block ${tip}`);
      assert.match(await error.textContent(), tip < 150 ? /Local wallet declined/ : /reached its recovery block/);
    }
  });

  await t.test('a funding locator checks the selected operation and distinguishes Guardian from Miden inclusion', async test => {
    const page = await open(await profile(test));
    await upload(page, { ...funded, noteId: word(33) });
    const check = panel(page).getByRole('button', { name: /^Check (funding|operation) status$/ });
    await page.evaluate(proposalId => { window.payments.status = { status: 'confirmed', receipt: { proposalId } }; }, creation.proposalId);
    await check.click();
    await page.waitForFunction(() => Boolean(window.payments.lookup));
    assert.equal(await panel(page).getByRole('alert').count(), 0, 'a canonical-only receipt can accompany an expected transaction ID');
    await panel(page).getByRole('status').filter({ hasText: /canonical.*inclusion remains unverified/i }).waitFor();
    assert.equal(await check.textContent(), 'Check operation status');
    await page.evaluate(() => { delete window.payments.status; });
    await check.click();
    await panel(page).getByRole('status').filter({ hasText: /included.*block 140/ }).waitFor();
    for (const partial of [{ txId: fundingTx }, { block: 140 }]) {
      await page.evaluate(receipt => { window.payments.status = { status: 'confirmed', receipt }; }, { proposalId: creation.proposalId, ...partial });
      await check.click();
      await panel(page).getByRole('status').filter({ hasText: /incomplete.*inclusion remains unverified/i }).waitFor();
    }
    await page.evaluate(proposalId => { window.payments.status = { status: 'confirmed', receipt: { proposalId, txId: '0x' + '9'.repeat(64), block: 140 } }; }, creation.proposalId);
    await check.click();
    await panel(page).getByRole('alert').filter({ hasText: 'receipt does not match' }).waitFor();
    assert.equal(await page.evaluate(() => window.payments.recoveries + window.payments.approvals), 0);
  });

  await t.test('each sender recovery attempt survives reload at the original and transaction checkpoints', async test => {
    const context = await profile(test), first = await open(context);
    const secondHandle = handle(7), secondTx = word(8);
    await upload(first, funded);
    await button(first, 'Review sender recovery').click();
    await first.evaluate(() => { window.payments.hold = 'before-signature'; });
    await button(first, 'Authorize with wallet').click();
    await first.waitForFunction(() => typeof window.payments.release === 'function');
    const reader = await open(context);
    const select = panel(reader).getByLabel('Saved funding record');
    await select.selectOption(creation.proposalId);
    assert.deepEqual(await read(reader, 'Download recovery operation handle'), recall);
    assert.equal(await first.evaluate(() => window.payments.signatures), 0);

    const second = await open(context, { ...config, recall: secondHandle, recoveryTx: secondTx });
    await panel(second).getByLabel('Saved funding record').selectOption(creation.proposalId);
    await button(second, 'Review sender recovery').click();
    await second.evaluate(() => { window.payments.hold = 'after-operation-update'; });
    await button(second, 'Authorize with wallet').click();
    await second.waitForFunction(() => typeof window.payments.release === 'function');
    await second.evaluate(handle => window.payments.updateOperation(handle), secondHandle);
    await assert.rejects(second.evaluate(handle => window.payments.updateOperation(handle),
      { ...secondHandle, txId: word(99), txExpiresAt: 142 }), /conflicts with the saved proposal/);
    await reader.reload();
    await connect(reader, config);
    await panel(reader).getByLabel('Saved funding record').selectOption(creation.proposalId);
    const attempt = item => panel(reader).getByRole('listitem').filter({ hasText: item.proposalId });
    await attempt(secondHandle).getByText(secondTx, { exact: true }).waitFor();
    await attempt(recall).getByRole('button', { name: 'Check sender recovery status' }).waitFor();
    assert.deepEqual(await read(reader, 'Download funding record'), funded);
    assert.equal(await second.evaluate(() => window.payments.broadcasts), 0);
    await Promise.all([first.evaluate(() => window.payments.release()), second.evaluate(() => window.payments.release())]);
    await attempt(secondHandle).getByRole('button', { name: 'Check sender recovery status' }).click();
    assert.deepEqual(await reader.evaluate(() => window.payments.lookup), { ...secondHandle, txId: secondTx, txExpiresAt: 142 });
  });

  await t.test('opens earlier funding rows and checks a standalone handle in a new profile without attaching a note', async test => {
    const legacy = await open(await profile(test), config, page => page.evaluate(({ wallet, funded }) => new Promise((resolve, reject) => {
      const open = indexedDB.open('gotty-recallable-payments-testnet', 1);
      open.onupgradeneeded = () => {
        const payments = open.result.createObjectStore('payments', { keyPath: ['wallet', 'operation.accountId', 'operation.proposalId'] });
        payments.createIndex('byAccount', ['wallet', 'operation.accountId']);
        payments.put({ wallet, ...funded });
      };
      open.onsuccess = () => { open.result.close(); resolve(); };
      open.onerror = () => reject(open.error);
    }), { wallet: config.wallet, funded }));
    await panel(legacy).getByLabel('Saved funding record').selectOption(creation.proposalId);
    assert.deepEqual(await read(legacy, 'Download funding record'), funded);
    assert.equal(await panel(legacy).getByRole('list', { name: 'Sender recovery attempts' }).count(), 0);

    const remote = await open(await profile(test)), original = { ...recall, txId: recoveryTx, txExpiresAt: 142 };
    await upload(remote, original, 'Import operation handle');
    await button(remote, 'Check operation status').click();
    await panel(remote).getByRole('status').filter({ hasText: /included.*block 140/ }).waitFor();
    assert.deepEqual(await remote.evaluate(() => window.payments.lookup), original);
    assert.equal(await button(remote, 'Review sender recovery').count(), 0);
    assert.equal(await panel(remote).getByRole('link', { name: 'Download funding record' }).count(), 0);
    assert.deepEqual(await remote.evaluate(() => [window.payments.recoveries, window.payments.approvals, window.payments.broadcasts]), [0, 0, 0]);
  });
});
