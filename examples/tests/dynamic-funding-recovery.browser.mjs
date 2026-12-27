import assert from 'node:assert/strict';
import { test } from 'node:test';
import { prepareArcDeposit } from '../../bridge/src/index.ts';
import { arcFixture, depositHash, sender, recipient } from '../../bridge/tests/arc-fixture.ts';
import { dynamicSessionFixture } from './browserFixture.mjs';
import { dynamicFixture } from './dynamic/fixture.mjs';

test('Fund account prevents a second tab from dispatching or archiving a live approval and saves the late hash', async t => {
  const { browser, origin } = await dynamicSessionFixture(t);
  const context = await browser.newContext();
  context.setDefaultTimeout(15000);
  const unexpected = [];
  await context.route('**/*', route => {
    if (new URL(route.request().url()).origin === new URL(origin).origin) return route.continue();
    unexpected.push('Unexpected external request');
    return route.abort();
  });
  async function connect(reconnect = false) {
    const page = await context.newPage();
    page.on('pageerror', error => unexpected.push(error.message));
    await page.goto(origin + '?external&bridge');
    const click = name => page.getByRole('button', { name, exact: true }).click();
    await click('Connect to Miden');
    await click(reconnect ? 'View deposit' : 'Fund account');
    if (!reconnect) {
      await page.getByLabel('Amount (USDC)').fill('1');
      await click('Review deposit');
    }
    await page.getByRole('button', { name: 'Approve USDC' }).waitFor();
    await page.evaluate(() => { window.signing.delayApproval = true; });
    return { page, click };
  }
  const first = await connect();
  const second = await connect(true);
  // Hold the journal lock until both tabs have competed for the prompt.
  await first.page.evaluate(() => new Promise(resolve => {
    const key = Object.keys(localStorage).find(key => key.startsWith('gotty:arc-testnet/'));
    navigator.locks.request(key, () => new Promise(release => { window.release = release; resolve(); }));
  }));
  await Promise.all([first.click('Approve USDC'), second.click('Approve USDC')]);
  const conflict = /A funding request is open in another tab/;
  const other = await Promise.any([first, second].map(async tab => {
    await tab.page.getByText(conflict).waitFor();
    return tab;
  }));
  const wallet = other === first ? second : first;
  await first.page.evaluate(() => window.release());
  await wallet.page.waitForFunction(() => !!window.signing.returnApproval);
  await other.click('Archive transfer');
  await other.click('Confirm archive');
  await other.page.getByText(conflict).waitFor();
  await other.click('Keep tracking');
  await wallet.page.evaluate(() => window.signing.returnApproval());
  const prompts = await Promise.all([first, second].map(async ({ page }) => {
    await page.getByText(/Waiting for the original USDC approval/).waitFor();
    await page.getByRole('link', { name: 'View approval' }).waitFor();
    return page.evaluate(() => JSON.parse(sessionStorage.prompts ?? '[]'));
  }));
  assert.deepEqual(prompts.flat(), ['approve']);
  assert.deepEqual(unexpected, []);
  await context.close();
});

async function savedArcFixture(t) {
  const { page, origin, button } = await dynamicFixture(t);
  page.setDefaultTimeout(10_000);
  const key = 'gotty:arc-testnet/v1/' + sender.toLowerCase() + '/' + recipient;
  await page.goto(origin + '?external&bridge');
  const prompts = () => page.evaluate(() => JSON.parse(sessionStorage.prompts ?? '[]'));
  async function claimFromDashboard(expected) {
    await button('Claim').click();
    await button('Authorize with wallet').click();
    await page.getByRole('alert').filter({ hasText: expected }).waitFor();
  }
  const dialog = page.getByRole('dialog', { name: 'Fund account' });
  async function seed(record) {
    await page.evaluate(({ key, record, input }) => {
      localStorage.setItem(key, record);
      if (JSON.parse(record).deposit.hash) sessionStorage.deposited = 'yes';
      sessionStorage.depositData = input;
    }, { key, record, input: arcFixture().state.input });
    await button('Connect to Miden').click();
    await button('View deposit').click();
  }
  async function archive() {
    await button('Archive transfer').click();
    await button('Confirm archive').click();
    await button('Review deposit').waitFor();
  }
  async function resume() {
    await dialog.getByRole('button', { name: /Resume Arc Testnet USDC/ }).click();
  }
  return { page, key, button, dialog, prompts, claimFromDashboard, seed, archive, resume };
}

const draft = prepareArcDeposit({ sender, recipient, amount: 1_000_000n });
const delivered = { ...draft, deposit: { afterBlock: '11', hash: depositHash } };

test('a dashboard claim made after archive is still reserved when the transfer resumes', async t => {
  const { page, button, dialog, prompts, claimFromDashboard, seed, archive, resume } = await savedArcFixture(t);
  await seed(JSON.stringify(delivered));
  await button('Review claim').waitFor();
  await archive();
  await button('Close').click();
  await claimFromDashboard(/transaction was interrupted/);
  assert.deepEqual(await prompts(), ['claim']);

  await page.reload();
  await button('Connect to Miden').click();
  await button('Fund account').click();
  await resume();
  await dialog.getByText(/Checking the original claim/).or(button('Review claim')).waitFor();
  assert.equal(await button('Review claim').count(), 0);
  await dialog.getByText(/Checking the original claim/).waitFor();
  await page.evaluate(() => { window.signing.included = true; });
  await button('Check status').click();
  await dialog.getByText('Block 109').waitFor();
  assert.deepEqual(await prompts(), ['claim']);
});

test('a differently formatted Arc record can be archived, restored and updated without losing its deposit', async t => {
  const { page, key, button, dialog, seed, archive, resume, prompts } = await savedArcFixture(t);
  const record = JSON.stringify({ deposit: { afterBlock: '11' }, ...draft }, null, 2);
  await seed(record);
  const hash = dialog.getByLabel('Original Arc transaction hash');
  await hash.or(dialog.getByText(/cannot read this saved transfer/)).waitFor();
  assert.equal(await hash.isVisible(), true);
  await archive();
  await resume();
  await hash.waitFor();
  assert.equal(await page.evaluate(key => localStorage.getItem(key), key), record);
  await page.evaluate(() => { sessionStorage.deposited = 'yes'; });
  await hash.fill(depositHash);
  await button('Recover from hash').click();
  await button('Review claim').waitFor();
  assert.equal(await page.evaluate(key => JSON.parse(localStorage.getItem(key)).deposit.hash, key), depositHash);
  assert.deepEqual(await prompts(), []);
});

test('a previously unreadable archive reopens only for the exact account and a supported record', async t => {
  const { page, key, button, dialog, prompts } = await savedArcFixture(t);
  const saved = JSON.stringify({ ...delivered, sender }, null, 2);
  await page.evaluate(({ key, saved, input }) => {
    const records = [saved, JSON.stringify({ ...JSON.parse(saved), recipient: '0x' + '99'.repeat(15) }),
      JSON.stringify({ ...JSON.parse(saved), nextAction: 'unknown' })];
    records.forEach((value, i) => {
      const time = Date.now() + i;
      localStorage.setItem(key + '/archive/' + time + '/' + i, JSON.stringify({ saved: value, time, unreadable: true }));
    });
    sessionStorage.deposited = 'yes';
    sessionStorage.depositData = input;
  }, { key, saved, input: arcFixture().state.input });
  await button('Connect to Miden').click();
  await button('Fund account').click();
  const resume = dialog.getByRole('button', { name: /Resume Arc Testnet USDC · 1 ·/ });
  await resume.click();
  await button('Review claim').waitFor();
  assert.equal(await page.evaluate(key => localStorage.getItem(key), key), saved);
  assert.equal(await page.evaluate(key => Object.keys(localStorage).filter(k => k.startsWith(key + '/archive/')).length, key), 2);
  assert.deepEqual(await prompts(), []);
});

test('the dashboard honors a lost claim across archive, reload and a different active transfer', async t => {
  const { page, key, button, prompts, claimFromDashboard, seed, archive } = await savedArcFixture(t);
  await seed(JSON.stringify(delivered));
  await button('Review claim').click();
  await button('Authorize with wallet').click();
  await page.getByText(/Checking the original claim/).waitFor();
  await claimFromDashboard(/already has a saved attempt/);
  assert.deepEqual(await prompts(), ['claim']);

  await button('View deposit').click();
  await archive();
  await page.reload();
  await button('Connect to Miden').click();
  await claimFromDashboard(/already has a saved attempt/);
  assert.deepEqual(await prompts(), ['claim']);

  await button('Fund account').click();
  await page.getByLabel('Amount (USDC)').fill('2');
  await button('Review deposit').click();
  await button('Approve USDC').waitFor();
  await button('Close').click();
  await claimFromDashboard(/already has a saved attempt/);
  assert.deepEqual(await prompts(), ['claim']);

  await page.evaluate(key => localStorage.setItem(key, '{damaged'), key);
  await page.reload();
  await button('Connect to Miden').click();
  await claimFromDashboard(/already has a saved attempt/);
  assert.deepEqual(await prompts(), ['claim']);
});

test('unreadable transfers leave unrelated claims available and archive only the reviewed bytes', async t => {
  const { page, key, button, dialog, prompts, claimFromDashboard } = await savedArcFixture(t);
  const unknown = JSON.stringify({ route: 'unknown-v2', amount: '2000000' });
  const damaged = '{incomplete';
  await page.evaluate(({ key, unknown }) => {
    localStorage.setItem(key, unknown);
    localStorage.setItem(key + '/delivery', 'original delivery');
  }, { key, unknown });
  await button('Connect to Miden').click();
  await button('View deposit').click();
  await dialog.getByText(/cannot read this saved transfer/i).waitFor();
  await button('Close').click();
  await claimFromDashboard(/transaction was interrupted/);
  assert.deepEqual(await prompts(), ['claim']);

  await button('View deposit').click();
  await button('Archive transfer').click();
  await page.evaluate(({ key, damaged }) => localStorage.setItem(key, damaged), { key, damaged });
  await button('Confirm archive').click();
  await dialog.getByText(/deposit changed/i).waitFor();
  assert.equal(await page.evaluate(key => localStorage.getItem(key), key), damaged);
  await button('Archive transfer').click();
  await button('Confirm archive').click();
  await button('Review deposit').waitFor();
  const saved = await page.evaluate(key => Object.keys(localStorage)
    .filter(id => id.startsWith(key + '/archive/')).map(id => JSON.parse(localStorage.getItem(id))), key);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].saved, damaged);
  assert.equal(saved[0].delivery, 'original delivery');
  assert.equal(await page.evaluate(key => localStorage.getItem(key), key), null);
});
