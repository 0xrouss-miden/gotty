import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { approvalHash, depositHash, issuer, noteId } from '../../bridge/tests/arc-fixture.ts';
import { dynamicFixture } from './dynamic/fixture.mjs';
import { arcKey, newArcFixture, savedArcFixture } from './dynamic/funding-fixture.mjs';

// Fail only the targeted write. The browser still stores earlier checkpoints normally.
async function blockArcWrite(page, stage) {
  const block = await page.evaluateHandle(({ key, stage }) => {
    const write = Storage.prototype.setItem;
    const control = { attempts: 0, restore() { Storage.prototype.setItem = write; } };
    function matches(id, value) {
      if (stage === 'delivery') return id === key + '/delivery';
      return id === key && (stage === 'draft' || JSON.parse(value)[stage]?.hash);
    }
    Storage.prototype.setItem = function (id, value) {
      if (this === localStorage && matches(id, value)) {
        control.attempts++;
        throw new DOMException('Full', 'QuotaExceededError');
      }
      return write.call(this, id, value);
    };
    return control;
  }, { key: arcKey, stage });
  return {
    restore: () => block.evaluate(control => control.restore()),
    waitForRetry: () => page.waitForFunction(control => control.attempts > 1, block),
  };
}

test('an offline route review offers a retry without implying a wallet transaction exists', async t => {
  const { page, button, prompts } = await newArcFixture(t);
  await page.evaluate(() => {
    window.testBridgeRpc = async () => { throw new Error('RPC offline'); };
  });
  await button('Review deposit').click();
  assert.match(await page.getByRole('alert').innerText(), /Could not check the funding route.+review the deposit again/);
  assert.equal(await page.evaluate(key => localStorage.getItem(key), arcKey), null);
  await page.evaluate(() => { delete window.testBridgeRpc; });
  await button('Review deposit').click();
  await button('Approve USDC').waitFor();
  assert.equal(await page.getByRole('alert').count(), 0);
  assert.deepEqual(await prompts(), []);
});

test('full storage stops a new draft and preserves a pending approval if its hash cannot be saved', async t => {
  const { page, button, prompts } = await newArcFixture(t);
  const saved = () => page.evaluate(key => JSON.parse(localStorage.getItem(key)), arcKey);
  const draft = await blockArcWrite(page, 'draft');
  const warning = page.getByRole('alert').filter({ hasText: /Browser storage is full/ });
  await button('Review deposit').click();
  assert.doesNotMatch(await warning.innerText(), /original request/);
  assert.equal(await saved(), null);
  assert.deepEqual(await prompts(), []);

  await draft.restore();
  await button('Review deposit').click();
  await button('Approve USDC').waitFor();
  await blockArcWrite(page, 'approval');
  await button('Approve USDC').click();
  await page.getByLabel('Original Arc transaction hash').waitFor();
  assert.match(await warning.innerText(), /check the original request/);
  assert.equal((await saved()).approval.hash, undefined);
  assert.equal(await button('Approve USDC').count(), 0);
  assert.deepEqual(await prompts(), ['approve']);
});

test('a recovered approval link survives an allowance outage and reload without another signature', async t => {
  const { page, button, prompts } = await newArcFixture(t);
  await page.evaluate(() => { window.signing.lostApproval = true; });
  await button('Review deposit').click();
  await button('Approve USDC').click();
  await page.getByLabel('Original Arc transaction hash').fill(approvalHash);
  await page.evaluate(() => { sessionStorage.approved = 'yes'; window.allowanceOffline = true; });
  await button('Recover from hash').click();
  await page.getByText(/Could not verify the saved transfer/).waitFor();
  const link = page.getByRole('link', { name: 'View approval' });
  assert.ok((await link.getAttribute('href')).endsWith('/tx/' + approvalHash));
  assert.equal(await button('Deposit USDC').count(), 0);
  await page.reload();
  await button('Connect to Miden').click();
  await button('View deposit').click();
  await button('Deposit USDC').waitFor();
  assert.ok((await link.getAttribute('href')).endsWith('/tx/' + approvalHash));
  assert.deepEqual(await prompts(), ['approve']);
});

test('a failed delivery write keeps the deposit and lets a status read retry without a signature', async t => {
  const { page, button, prompts, seed } = await savedArcFixture(t);
  const block = await blockArcWrite(page, 'delivery');
  await seed();
  await page.getByText(/Browser storage is full/).waitFor();
  assert.equal(await button('Review claim').count(), 0);
  assert.equal(await page.evaluate(key => JSON.parse(localStorage.getItem(key)).deposit.hash, arcKey), depositHash);
  await block.restore();
  await button('Check status').click();
  await button('Review claim').waitFor();
  assert.equal(await page.getByRole('alert').count(), 0);
  assert.deepEqual(await prompts(), []);
});

for (const stage of ['deposit', 'delivery']) {
  test('a lost wallet reply and a failed ' + stage + ' write stay visible until each is resolved', async t => {
    const { page, button, prompts } = await newArcFixture(t);
    await page.clock.install();
    await page.evaluate(() => { sessionStorage.approved = 'yes'; });
    await button('Review deposit').click();
    await button('Deposit USDC').click();
    const warning = page.getByText(/Check the original request in your wallet/);
    await warning.waitFor();
    await page.getByLabel('Original Arc transaction hash').waitFor();
    const block = await blockArcWrite(page, stage);
    await page.evaluate(() => { sessionStorage.deposited = 'yes'; });
    await page.clock.fastForward(6_100);
    if (stage === 'delivery') {
      await page.getByText(/Waiting for Circle’s attestation/).waitFor();
      await page.clock.fastForward(6_100);
    }
    await page.getByText('Showing your saved transfer.').waitFor();
    const full = page.getByText(/Browser storage is full/);
    assert.equal(await warning.isVisible(), true);
    assert.equal(await full.isVisible(), true);
    assert.equal(await button('Deposit USDC').count(), 0);

    await button('Check status').click();
    await block.waitForRetry();
    assert.equal(await warning.isVisible(), true);
    assert.equal(await full.isVisible(), true);
    await block.restore();
    await button('Check status').click();
    if (stage === 'deposit') {
      await page.getByText(/Waiting for Circle’s attestation/).waitFor();
      assert.equal(await warning.isVisible(), true);
      assert.equal(await full.count(), 0);
      await page.clock.fastForward(6_100);
    }
    await button('Review claim').waitFor();
    assert.equal(await page.getByRole('alert').count(), 0);
    assert.deepEqual(await prompts(), ['deposit']);
  });
}

test('Fund account recovers an approval, a lost Arc reply and a Miden claim after reload without another signature', async t => {
  const { page, origin, button } = await dynamicFixture(t);
  page.setDefaultTimeout(7500);
  await page.setViewportSize({ width: 360, height: 800 });
  async function connect(reload = false) {
    if (reload) await page.reload();
    else await page.goto(origin + '?external&bridge');
    await page.addStyleTag({ path: fileURLToPath(new URL('../../demo/src/styles.css', import.meta.url)) });
    await button('Connect to Miden').click();
    await button('Fund account').waitFor();
    assert.ok(await page.locator('.balance-actions button').evaluateAll(buttons =>
      buttons.every(button => button.clientHeight < 54 && button.scrollWidth <= button.clientWidth)));
    await button(reload ? 'View deposit' : 'Fund account').click();
  }
  const dialog = page.getByRole('dialog', { name: 'Fund account' });
  await connect();
  await dialog.getByLabel('Amount (USDC)').fill('1');
  await button('Review deposit').click();
  await button('Approve USDC').waitFor();
  await dialog.getByText('Miden issuer', { exact: true }).waitFor();
  await dialog.getByText(issuer, { exact: true }).waitFor();
  assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth));
  await button('Approve USDC').click();
  await dialog.getByText(/Waiting for the original USDC approval/).waitFor();
  await page.evaluate(() => { sessionStorage.approved = 'yes'; });
  await connect(true);
  await button('Deposit USDC').click();
  await dialog.getByLabel('Original Arc transaction hash').waitFor();
  await button('Archive transfer').click();
  await button('Keep tracking').click();
  await button('Archive transfer').click();
  await button('Confirm archive').click();
  await button('Review deposit').waitFor();
  await page.reload();
  await button('Connect to Miden').click();
  await button('Fund account').click();
  await page.getByRole('button', { name: /Resume Arc Testnet USDC/ }).click();
  await dialog.getByLabel('Original Arc transaction hash').waitFor();
  assert.deepEqual(await page.evaluate(() => JSON.parse(sessionStorage.prompts)), ['approve', 'deposit']);
  await page.evaluate(() => { sessionStorage.deposited = 'yes'; });
  await connect(true);
  // A later matching event alone is ambiguous after archiving. Require the
  // wallet's actual hash, even if the transfer has since been restored.
  await dialog.getByLabel('Original Arc transaction hash').fill(depositHash.toUpperCase());
  // Keep the attestation pending through the immediate status poll until reload.
  await page.evaluate(() => { window.circlePending = true; });
  await button('Recover from hash').click();
  await dialog.getByText(/Waiting for Circle’s attestation/).waitFor();
  assert.equal(await page.evaluate(key => JSON.parse(localStorage.getItem(key)).deposit.hash, arcKey), depositHash);
  await page.evaluate(() => { sessionStorage.circleOffline = 'yes'; });
  await connect(true);
  await dialog.getByText(/Could not verify the saved transfer/).waitFor();
  await dialog.getByRole('link', { name: 'View deposit' }).waitFor();
  assert.equal(await button('Deposit USDC').count(), 0);
  await page.evaluate(() => { delete sessionStorage.circleOffline; });
  await connect(true);
  await button('Review claim').click();
  await button('Authorize with wallet').click();
  await page.getByText(/Checking the original claim/).waitFor();
  await page.evaluate(() => { sessionStorage.circleOffline = 'yes'; });
  await connect(true);
  await dialog.getByText(/Checking the original claim/).waitFor();
  assert.equal(await button('Review claim').count(), 0);
  assert.equal(await button('Done').count(), 0);
  await page.evaluate(() => { window.signing.included = true; window.signing.otherClaim = true; });
  await button('Check status').click();
  await dialog.getByText(/Checking that the confirmed transaction/).waitFor();
  assert.equal(await button('Done').count(), 0);
  await page.evaluate(() => { window.signing.otherClaim = false; });
  await button('Check status').click();
  await dialog.getByText(/Waiting to verify the original deposit/).waitFor();
  assert.equal(await button('Done').count(), 0);
  await page.evaluate(() => { delete sessionStorage.circleOffline; });
  await button('Check status').click();
  await dialog.getByText('Block 109').waitFor();
  assert.deepEqual(await page.evaluate(() => JSON.parse(sessionStorage.prompts)), ['approve', 'deposit', 'claim']);
  await button('Done').click();
  await dialog.waitFor({ state: 'detached' });
  await button('View deposit').waitFor({ state: 'detached' });
  await page.reload();
  await button('Connect to Miden').click();
  await button('Fund account').click();
  await button('Review deposit').waitFor();
});

async function showRemoteClaim(page) {
  await page.evaluate(({ issuer, noteId }) => {
    window.signing.history = [{
      nonce: 2, timestamp: '2026-01-02T03:04:05Z', status: 'canonical', outputNotes: [],
      inputNotes: [{ noteId, tag: 'p2id', noteType: 'public',
        assets: [{ kind: 'fungible', assetId: issuer, amount: '1000000' }] }],
    }];
  }, { issuer, noteId });
}

test('a history outage keeps a remote claim visible until a successful refresh', async t => {
  const { page, button, dialog, prompts, seed } = await savedArcFixture(t);
  await showRemoteClaim(page);
  await seed();
  const claimed = dialog.getByText(/history shows this note was claimed/);
  await claimed.waitFor();

  // A failed refresh must not offer a second claim. The next successful
  // history read still supersedes the last visible page.
  await button('Close').click();
  await page.evaluate(() => { window.signing.historyUnavailable = true; });
  await button('Refresh').click();
  const unavailable = page.getByText(/Payment history is temporarily unavailable/);
  await unavailable.waitFor();
  await button('View deposit').click();
  await claimed.or(button('Review claim')).waitFor();
  assert.equal(await button('Review claim').count(), 0);
  assert.equal(await claimed.count(), 1);
  assert.equal(await button('Done').count(), 0);
  await button('Close').click();
  await page.evaluate(() => { window.signing.historyUnavailable = false; window.signing.history = []; });
  await button('Refresh').click();
  await unavailable.waitFor({ state: 'hidden' });
  await button('View deposit').click();
  await button('Review claim').waitFor();
  assert.deepEqual(await prompts(), []);
});

test('Fund account isolates identical Arc deposits and frees the slot after an unanswered approval or remote claim', async t => {
  const { page, origin, button } = await dynamicFixture(t);
  page.setDefaultTimeout(15000);
  const dialog = page.getByRole('dialog', { name: 'Fund account' });
  async function connect(reload = false) {
    if (reload) await page.reload();
    else await page.goto(origin + '?external&bridge');
    await button('Connect to Miden').click();
    await button(reload ? 'View deposit' : 'Fund account').click();
  }
  async function review() {
    await dialog.getByLabel('Amount (USDC)').fill('1');
    await button('Review deposit').click();
  }
  async function archive() {
    await button('Archive transfer').click();
    await button('Confirm archive').click();
    await button('Review deposit').waitFor();
  }
  await connect();
  await review();
  await page.evaluate(() => { window.signing.lostApproval = true; });
  await button('Approve USDC').click();
  await dialog.getByText(/Waiting for the original USDC approval/).waitFor();
  await connect(true);
  await archive();
  assert.deepEqual(await page.evaluate(() => JSON.parse(sessionStorage.prompts)), ['approve']);

  // The approval eventually landed. The first deposit prompt lost its
  // response, and the user explicitly archived it before starting another.
  await page.evaluate(() => { sessionStorage.approved = 'yes'; });
  await review();
  await button('Deposit USDC').click();
  await dialog.getByLabel('Original Arc transaction hash').waitFor();
  await archive();
  await review();
  await button('Deposit USDC').click();
  await dialog.getByLabel('Original Arc transaction hash').waitFor();
  await page.evaluate(() => { sessionStorage.deposited = 'yes'; });
  await connect(true);
  await dialog.getByText(/Another deposit could match/).waitFor();
  await dialog.getByLabel('Original Arc transaction hash').fill(depositHash);
  await button('Recover from hash').click();
  await page.evaluate(() => { window.signing.consumed = true; });
  await button('Review claim').click();
  await dialog.getByText(/This note has already been claimed/).waitFor();

  // The other host holds the receipt. Recent Guardian history can suppress
  // another claim prompt, but must never become a made-up local receipt.
  await page.reload();
  await showRemoteClaim(page);
  await button('Connect to Miden').click();
  await button('View deposit').click();
  await dialog.getByText(/history shows this note was claimed/).waitFor();
  assert.equal(await button('Review claim').count(), 0);
  assert.equal(await button('Done').count(), 0);
  assert.equal(await dialog.getByText('Claim confirmed').count(), 0);
  await archive();
  assert.deepEqual(await page.evaluate(() => JSON.parse(sessionStorage.prompts)), ['approve', 'deposit', 'deposit']);
  const archived = dialog.getByRole('button', { name: /Resume Arc Testnet USDC/ });
  await archived.nth(2).waitFor();
  assert.equal(await archived.count(), 3);
});
