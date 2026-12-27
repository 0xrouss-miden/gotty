import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { keccak256 } from 'viem';
import { issuer } from '../../bridge/tests/arc-fixture.ts';
import { dynamicFixture } from './dynamic/fixture.mjs';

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
  await dialog.getByLabel('Original Arc transaction hash').fill('0x' + '2'.padStart(64, '0'));
  await button('Recover from hash').click();
  await dialog.getByText(/Waiting for Circle’s attestation/).waitFor();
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

for (const request of ['transaction', 'permission']) {
  test('ending the session after the final access check prevents the ' + request + ' prompt', async t => {
    const { page, origin, button } = await dynamicFixture(t);
    await page.goto(origin + '?external&bridge');
    await button('Connect to Miden').click();
    await button('Fund account').click();
    await page.getByLabel('Amount (USDC)').fill('1');
    await button('Review deposit').click();
    await button('Approve USDC').waitFor();
    if (request === 'permission') {
      await page.evaluate(() => { window.signing.accountAccess = 'hidden'; });
      await button('Approve USDC').click();
      await button('Review wallet access').waitFor();
    }
    await page.evaluate(request => {
      const key = Object.keys(localStorage).find(key => key.startsWith('gotty:arc-testnet/'));
      window.signing.onChainRead = () => {
        if (request === 'transaction' && !JSON.parse(localStorage.getItem(key)).approval) return;
        delete window.signing.onChainRead;
        // Disconnect between the resolved access check and the caller resuming.
        queueMicrotask(() => queueMicrotask(window.signing.suspend));
      };
    }, request);
    await button(request === 'permission' ? 'Review wallet access' : 'Approve USDC').click();
    await button('Reconnect to Miden').waitFor();
    assert.deepEqual(await page.evaluate(() => JSON.parse(sessionStorage.prompts ?? '[]')), []);
    await button('Reconnect to Miden').click();
    await button('View deposit').click();
    await button('Approve USDC').waitFor();
    assert.deepEqual(await page.evaluate(() => JSON.parse(sessionStorage.prompts ?? '[]')), []);
  });
}

test('a wallet permission refusal releases only the unsent approval and never retries on reconnect or switch', async t => {
  const { page, origin, button } = await dynamicFixture(t);
  const prompts = () => page.evaluate(() => JSON.parse(sessionStorage.prompts));
  await page.goto(origin + '?external&bridge');
  await button('Connect to Miden').click();
  await button('Fund account').click();
  await page.getByLabel('Amount (USDC)').fill('1');
  await button('Review deposit').click();
  await page.evaluate(() => { window.signing.unauthorized = true; });
  await button('Approve USDC').click();
  await page.getByText(/did not authorize this account on Arc Testnet/).waitFor();
  assert.deepEqual(await prompts(), ['approve']);
  assert.equal(await page.getByLabel('Original Arc transaction hash').count(), 0);
  await button('Review wallet access').click();
  await page.waitForFunction(() => JSON.parse(sessionStorage.prompts).includes('access'));
  await button('Review wallet access').waitFor({ state: 'detached' });
  assert.deepEqual(await prompts(), ['approve', 'access']);

  await page.evaluate(() => { Object.assign(window.signing, { unauthorized: true, switchDuringAccess: true }); });
  await button('Approve USDC').click();
  await button('Review wallet access').click();
  await page.getByText(/Select the original account on Arc Testnet/).waitFor();
  await button('Approve USDC').click();
  await page.getByText(/Select the original account on Arc Testnet/).waitFor();
  assert.deepEqual(await prompts(), ['approve', 'access', 'approve', 'access']);

  await page.evaluate(() => { delete window.signing.activeAddress; });
  await button('Approve USDC').click();
  await page.getByText(/Waiting for the original USDC approval/).waitFor();
  assert.deepEqual(await prompts(), ['approve', 'access', 'approve', 'access', 'approve']);
});

test('wallet access can be restored when accounts are hidden, without submitting the reviewed transaction', async t => {
  const { page, origin, button } = await dynamicFixture(t);
  page.setDefaultTimeout(7500);
  const prompts = () => page.evaluate(() => JSON.parse(sessionStorage.prompts ?? '[]'));
  await page.goto(origin + '?external&bridge');
  await button('Connect to Miden').click();
  await button('Fund account').click();
  await page.getByLabel('Amount (USDC)').fill('1');
  await button('Review deposit').click();
  const expected = [];
  for (const access of ['hidden', 'denied']) {
    await page.evaluate(access => { window.signing.accountAccess = access; }, access);
    await button('Approve USDC').click();
    await button('Review wallet access').waitFor();
    assert.deepEqual(await prompts(), expected);
    await button('Review wallet access').click();
    expected.push('access');
    await page.waitForFunction(count => JSON.parse(sessionStorage.prompts ?? '[]').length === count, expected.length);
    await button('Review wallet access').waitFor({ state: 'detached' });
    assert.deepEqual(await prompts(), expected);
  }
  await button('Approve USDC').click();
  await page.getByText(/Waiting for the original USDC approval/).waitFor();
  assert.deepEqual(await prompts(), ['access', 'access', 'approve']);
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
  await dialog.getByLabel('Original Arc transaction hash').fill('0x' + '2'.padStart(64, '0'));
  await button('Recover from hash').click();
  await page.evaluate(() => { window.signing.consumed = true; });
  await button('Review claim').click();
  await dialog.getByText(/This note has already been claimed/).waitFor();

  // The other host holds the receipt. Recent Guardian history can suppress
  // another claim prompt, but must never become a made-up local receipt.
  const { issuer, noteId } = await import('../../bridge/tests/arc-fixture.ts');
  await page.reload();
  await page.evaluate(({ issuer, noteId }) => {
    window.signing.history = [{
      nonce: 2, timestamp: '2026-01-02T03:04:05Z', status: 'canonical', outputNotes: [],
      inputNotes: [{ noteId, tag: 'p2id', noteType: 'public',
        assets: [{ kind: 'fungible', assetId: issuer, amount: '1000000' }] }],
    }];
  }, { issuer, noteId });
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

async function embeddedFunding(t) {
  const fixture = await dynamicFixture(t);
  const { page, origin, button } = fixture;
  page.setDefaultTimeout(10000);
  const broadcasts = [];
  const hash = keccak256('0x1234');
  await page.route('https://rpc.testnet.arc.io/**', async route => {
    const { method, id } = route.request().postDataJSON();
    const results = {
      eth_chainId: '0x4cef52', eth_getTransactionCount: '0x1', eth_estimateGas: '0xc350', eth_getBalance: '0x1bc16d674ec80000',
      eth_getBlockByNumber: { number: '0xa', baseFeePerGas: '0x3b9aca00', transactions: [] },
      eth_maxPriorityFeePerGas: '0x3b9aca00', eth_sendRawTransaction: hash,
    };
    if (method === 'eth_sendRawTransaction') broadcasts.push(await page.evaluate(() => {
      const key = Object.keys(localStorage).find(key => key.startsWith('gotty:arc-testnet/'));
      return JSON.parse(localStorage.getItem(key))?.approval?.hash;
    }));
    await route.fulfill({ json: { id, jsonrpc: '2.0', result: results[method] } });
  });
  await page.goto(origin + '?bridge');
  await button('Connect to Miden').click();
  await button('Fund account').click();
  await page.getByLabel('Amount (USDC)').fill('1');
  await button('Review deposit').click();
  await button('Approve USDC').click();
  await page.getByText('Maximum Arc gas').waitFor();
  return { ...fixture, broadcasts, hash };
}

test('switching wallet during funding MFA invalidates the late verification before signing', async t => {
  const { page, button, sign, challenge, broadcasts } = await embeddedFunding(t);
  await page.evaluate(() => { window.setup.delaySigning = true; });
  await button('Sign approval').click();
  await sign();
  await page.evaluate(() => {
    window.signing.otherWallet = '0x' + '99'.repeat(20);
    window.signing.updateUser({ sessionId: 'replacement' });
  });
  await challenge.waitFor({ state: 'detached' });
  await button('Connect to Miden').waitFor();
  await page.evaluate(() => window.setup.releaseSigning());
  await page.waitForFunction(() => window.setup.verifiedArc);
  assert.deepEqual(broadcasts, []);
  assert.equal(await page.evaluate(() => sessionStorage.prompts), undefined);
  assert.equal(await page.evaluate(() => {
    const key = Object.keys(localStorage).find(key => key.startsWith('gotty:arc-testnet/'));
    return JSON.parse(localStorage.getItem(key)).approval;
  }), undefined);
});

test('Fund account shows embedded Arc gas and saves the hash before broadcasting once', async t => {
  const { page, button, sign, broadcasts, hash } = await embeddedFunding(t);
  await button('Cancel').click();
  assert.deepEqual(broadcasts, []);
  await button('Approve USDC').click();
  await button('Sign approval').click();
  await sign();
  await page.getByText(/Waiting for the original USDC approval/).waitFor();
  assert.deepEqual(broadcasts, [hash]);
  assert.deepEqual(await page.evaluate(() => JSON.parse(sessionStorage.prompts)), ['sign']);
});
