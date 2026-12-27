import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { keccak256 } from 'viem';
import { dynamicSessionFixture } from './browserFixture.mjs';

async function dynamicFixture(t) {
  const { browser, origin } = await dynamicSessionFixture(t);
  const page = await browser.newPage();
  const faults = [];
  page.on('pageerror', error => faults.push(error.message));
  page.on('console', message => { if (message.type() === 'error') faults.push(message.text()); });
  await page.route('**/*', route => {
    if (new URL(route.request().url()).origin === new URL(origin).origin) return route.continue();
    faults.push('Unexpected external request');
    return route.abort();
  });

  const button = name => page.getByRole('button', { name, exact: true });
  const challenge = page.getByRole('dialog', { name: 'Verify with Dynamic' });
  const verify = challenge.getByRole('button', { name: 'Verify', exact: true });
  const input = challenge.getByLabel('Verification code');
  // Distinct entries expose stale values across retries, reconnects and replacement claims.
  let entry = 0;
  async function sign({ passkey = false } = {}) {
    const code = passkey ? '' : String(++entry).padStart(6, '0');
    if (!passkey) await input.fill(code);
    await page.evaluate(value => { window.signing.expectedCode = value; }, code);
    await verify.click();
    assert.equal(await page.evaluate(() => 'expectedCode' in window.signing), false,
      'The simulated verifier must receive exactly the current entry before the response is released');
  }
  t.after(() => assert.deepEqual(faults, []));
  return { page, origin, button, challenge, verify, input, sign, faults };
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
  assert.equal(await dialog.getByRole('button', { name: /Resume Arc Testnet USDC/ }).count(), 3);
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

test('the demo keeps recovery controls aligned with the wallet at narrow and wide widths', async t => {
  const { page, origin, button } = await dynamicFixture(t);
  await page.goto(origin);
  await page.addStyleTag({ path: fileURLToPath(new URL('../../demo/src/styles.css', import.meta.url)) });
  await button('Connect to Miden').click();
  for (const name of ['Recallable USDCx payments', 'Recover an expired Guardian candidate', 'Pilot diagnostics']) {
    await page.getByText(name, { exact: true }).click();
  }
  await page.getByLabel('Recipient Miden address').fill('mtst1' + 'a'.repeat(65));
  for (const width of [320, 390, 646, 801, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    const fits = await page.evaluate(() => {
      const grid = document.querySelector('.wallet-grid').getBoundingClientRect();
      const panels = [...document.querySelectorAll('details[open]')];
      return document.documentElement.scrollWidth <= innerWidth && panels.length === 3 && panels.every(panel => {
        const bounds = panel.getBoundingClientRect();
        return Math.abs(bounds.left - grid.left) <= 1 && Math.abs(bounds.right - grid.right) <= 1 &&
          panel.scrollWidth <= panel.clientWidth + 1;
      });
    });
    assert.ok(fits, `Recovery panel overflow or misalignment at ${width}px`);
  }
});

test('recovered activity identifies equal payments by note without a transaction link or wallet request', async t => {
  const { page, origin, button } = await dynamicFixture(t);
  page.setDefaultTimeout(5000);
  const ids = ['a', 'b', 'c'].map(value => '0x' + value.repeat(64));
  async function open(ids) {
    await page.goto(origin);
    await page.addStyleTag({ path: fileURLToPath(new URL('../../demo/src/styles.css', import.meta.url)) });
    await page.evaluate(ids => {
      window.signing.history = ids.map((noteId, index) => {
        const assets = [{ kind: 'fungible', assetId: '0x4cbdcaffe75f0a317482224dae6436', amount: '1000' }];
        const note = { noteId, tag: index === 1 ? 'p2ide' : 'p2id', noteType: index === 1 ? 'public' : 'private', assets, recipient: '0x' + '55'.repeat(15) };
        return { nonce: 3 - index, status: 'canonical', timestamp: '2026-01-01T12:00:00Z', decodeWarnings: [],
          inputNotes: index < 2 ? [note] : [], outputNotes: index < 2 ? [] : [note] };
      });
    }, ids);
    await button('Connect to Miden').click();
  }
  await open(ids);
  const activity = page.locator('section').filter({ has: page.getByRole('heading', { name: 'Confirmed activity' }) });
  await activity.getByText('Sent', { exact: true }).waitFor();
  const rows = activity.getByRole('listitem');
  assert.equal(await rows.count(), ids.length);
  for (const [index, id] of ids.entries()) {
    const row = rows.nth(index);
    await row.getByText((index < 2 ? '+' : '−') + '0.001 USDCx', { exact: true }).waitFor();
    assert.equal(await row.getByText('To 0x55555555…5555555', { exact: true }).count(), index < 2 ? 0 : 1);
    const toggle = row.locator('summary').filter({ hasText: 'Note ID' });
    const fullId = row.getByText(id, { exact: true });
    assert.equal(await fullId.isVisible(), false);
    await toggle.press('Enter');
    await fullId.waitFor();
    for (const width of [320, 390, 1280]) {
      await page.setViewportSize({ width, height: 740 });
      assert.equal(await row.evaluate(el => el.scrollWidth <= el.clientWidth + 1 && el.getBoundingClientRect().right <= innerWidth), true);
    }
    await toggle.press('Enter');
    assert.equal(await fullId.isVisible(), false);
  }
  assert.equal(await activity.getByRole('link').count(), 0);

  // Only the sender of a private note can hand it over, and Guardian may still be recording it.
  const download = activity.getByRole('button', { name: 'Download note file' });
  assert.deepEqual(await activity.getByRole('listitem').getByRole('button').allInnerTexts(), ['Deliver note', 'Download note file']);
  await download.click();
  await page.getByRole('alert').filter({ hasText: 'Guardian did not return this private note' }).waitFor();
  await page.evaluate(noteId => {
    window.signing.noteFile = { nonce: 1, noteId, assets: [{ faucetId: '0x' + '44'.repeat(15), amount: 1000n }], bytes: Uint8Array.of(1, 2, 3) };
  }, ids[2]);
  const [saved] = await Promise.all([page.waitForEvent('download'), download.click()]);
  assert.equal(saved.suggestedFilename(), `miden-note-${ids[2]}.json`);
  assert.deepEqual(JSON.parse(await readFile(await saved.path(), 'utf8')),
    { version: 1, noteId: ids[2], faucetId: '0x' + '44'.repeat(15), bytes: 'AQID' });
  await page.getByRole('status').filter({ hasText: 'Note file downloaded' }).waitFor();
  assert.equal(await page.getByRole('alert').count(), 0);

  // An earlier payment reaches Note Transport only after the user reads what that service exposes.
  const deliver = activity.getByRole('button', { name: 'Deliver note' });
  const dialog = page.getByRole('dialog', { name: 'Deliver private note' });
  const again = activity.getByRole('button', { name: 'Deliver again' });
  const delivered = activity.getByText('Delivered to Note Transport');
  const calls = () => page.evaluate(() => [window.signing.deliveries, window.signing.signatures, window.signing.submissions]);
  const close = () => dialog.getByRole('button', { name: 'Close', exact: true }).last().click();
  await deliver.click();
  await dialog.getByText('Anyone can read its amount, token, sender and recipient there.', { exact: false }).waitFor();
  await dialog.getByText('0x' + '55'.repeat(15), { exact: true }).waitFor();
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  assert.deepEqual(await calls(), [[], 0, 0]);
  for (const [changes, role, message] of [
    [{ relayFailure: true }, 'alert', 'Unable to deliver this note. Try again, or download its note file.'],
    [{ relayFailure: false, awaitingNode: true }, 'alert', 'Miden has not confirmed this payment yet.'],
    [{ awaitingNode: false }, 'status', 'Note delivered to Note Transport.'],
  ]) {
    await page.evaluate(changes => { Object.assign(window.signing, changes); }, changes);
    await deliver.click();
    await dialog.getByRole('button', { name: 'Deliver note' }).click();
    await dialog.getByRole(role).filter({ hasText: message }).waitFor();
    await close();
    await (role === 'alert' ? deliver : again).waitFor();
    assert.equal(await delivered.count(), role === 'alert' ? 0 : 1);
  }
  assert.deepEqual(await calls(), [Array(3).fill([1, ids[2]]), 0, 0]);

  // A claim of that note and another payment stay unmarked. A reload keeps the delivery.
  await open([ids[2], ids[1], ids[0]]);
  await deliver.waitFor();
  assert.equal(await delivered.count(), 0);
  await open(ids);
  assert.ok(Math.abs(Date.now() - Date.parse(await delivered.locator('time').getAttribute('datetime'))) < 60_000);
  // A browser that blocks storage can still deliver.
  await again.click();
  await page.evaluate(() => {
    Storage.prototype.getItem = Storage.prototype.setItem = () => { throw new DOMException('private fixture', 'SecurityError'); };
  });
  await dialog.getByRole('button', { name: 'Deliver note' }).click();
  await dialog.getByRole('status').filter({ hasText: 'Note delivered to Note Transport.' }).waitFor();
  await close();
  await deliver.waitFor();

  // The account reports its last 12 transactions. An older payment stays within reach.
  await page.evaluate(() => {
    const [claim, , payment] = window.signing.history;
    window.signing.history = [...Array.from({ length: 29 }, (_, index) => ({ ...claim, nonce: 30 - index,
      inputNotes: [{ ...claim.inputNotes[0], noteId: '0x' + index.toString(16).padStart(64, '0') }] })), payment];
  });
  await button('Refresh').click();
  const earlier = button('Show earlier activity');
  for (const shown of [12, 13, 26]) {
    await rows.nth(shown - 1).waitFor();
    assert.deepEqual([await rows.count(), await download.count()], [shown, 0]);
    await earlier.click();
  }
  await download.waitFor();
  assert.deepEqual([await rows.count(), await earlier.count()], [30, 0]);
  assert.deepEqual(await calls(), [[[1, ids[2]]], 0, 0]);
});

test('a history outage keeps this session’s earlier notes and actions until an empty result or wallet change', async t => {
  const { page, origin, button } = await dynamicFixture(t);
  page.setDefaultTimeout(5000);
  await page.goto(origin);
  const history = Array.from({ length: 14 }, (_, index) => {
    const noteId = '0x' + (14 - index).toString(16).padStart(64, '0');
    const assets = [{ kind: 'fungible', assetId: '0x' + '33'.repeat(15), amount: '1000' }];
    return { nonce: 14 - index, timestamp: '2026-01-01T12:00:00Z', inputNotes: [],
      outputNotes: [{ noteId, tag: 'p2id', noteType: index === 13 ? 'private' : 'public', assets }] };
  });
  const oldest = history.at(-1).outputNotes[0];
  await page.evaluate(({ history, oldest }) => {
    window.signing.history = history;
    window.signing.noteFile = { nonce: 1, noteId: oldest.noteId, assets: [{ faucetId: oldest.assets[0].assetId }], bytes: [1] };
  }, { history, oldest });
  const rows = page.locator('li').filter({ has: page.locator('details.activity-details') });
  const warning = page.getByRole('status').filter({ hasText: 'Payment history is temporarily unavailable.' });
  const empty = page.getByText('No transactions yet.', { exact: true });
  const download = button('Download note file');
  const refresh = async changes => {
    await page.evaluate(changes => { Object.assign(window.signing, changes); }, changes);
    await button('Refresh').click();
  };
  await button('Connect to Miden').click();
  await rows.nth(11).waitFor();
  for (const index of [12, 13]) {
    await button('Show earlier activity').click();
    await rows.nth(index).waitFor();
  }
  await refresh({ historyUnavailable: true, balance: 7000n });
  await warning.filter({ hasText: 'may be out of date' }).waitFor();
  await page.getByText('7000 base units', { exact: true }).waitFor();
  assert.deepEqual([await rows.count(), await empty.count()], [14, 0]);
  const [file] = await Promise.all([page.waitForEvent('download'), download.click()]);
  assert.equal(file.suggestedFilename(), `miden-note-${oldest.noteId}.json`);
  await button('Deliver note').click();
  await page.getByRole('dialog', { name: 'Deliver private note' }).getByRole('button', { name: 'Cancel' }).click();
  await refresh({ historyUnavailable: false, history: [] });
  await empty.waitFor();
  assert.deepEqual([await warning.count(), await rows.count(), await download.count()], [0, 0, 0]);

  await refresh({ history });
  await rows.nth(11).waitFor();
  assert.equal(await rows.count(), 12);
  await refresh({ historyUnavailable: true });
  await warning.filter({ hasText: 'may be out of date' }).waitFor();
  const other = '0x' + '77'.repeat(20);
  await page.evaluate(address => {
    window.signing.otherWallet = address;
    window.signing.updateUser({ sessionId: 'replacement' });
  }, other);
  await button('Connect to Miden').click();
  await page.getByText(other, { exact: true }).waitFor();
  await warning.waitFor();
  assert.doesNotMatch(await warning.innerText(), /out of date/);
  assert.deepEqual([await rows.count(), await empty.count(), await download.count()], [0, 0, 0]);
  assert.deepEqual(await page.evaluate(() => [window.signing.signatures, window.signing.submissions]), [0, 0]);
});

test('the demo waits for both a transaction and a block before announcing inclusion', async t => {
  const { page, origin, button } = await dynamicFixture(t);
  page.setDefaultTimeout(5000);
  await page.goto(origin);
  await button('Connect to Miden').click();
  const proposalId = '0x' + '11'.repeat(32), txId = '0x' + '22'.repeat(32);
  const notice = page.locator('main.dashboard .notice');
  const link = notice.getByRole('link', { name: 'View transaction' });
  const refresh = async receipt => {
    await page.evaluate(receipt => { window.signing.receipt = receipt; }, receipt);
    await button('Refresh').click();
  };
  for (const receipt of [{ proposalId }, { proposalId, txId }, { proposalId, block: 101 }]) {
    await refresh(receipt);
    await notice.filter({ hasText: 'Guardian confirmed the proposal. Inclusion is unverified.' }).waitFor();
    assert.match(await notice.getAttribute('class'), /\binfo\b/);
    assert.equal(await link.count(), 0);
    await refresh({ proposalId, txId, block: 101 });
    await notice.filter({ hasText: 'Transaction confirmed on Miden · Block 101.' }).waitFor();
    assert.match(await notice.getAttribute('class'), /\bsuccess\b/);
    assert.ok((await link.getAttribute('href')).endsWith('/tx/' + txId));
  }
});

test('the demo shows which private payments were claimed without a wallet request', async t => {
  const { page, origin, button } = await dynamicFixture(t);
  page.setDefaultTimeout(5000);
  const ids = ['a', 'b', 'c'].map(value => '0x' + value.repeat(64));
  const payments = [[3, ids[0]], [1, ids[2]]];
  const rows = page.locator('section').filter({ has: page.getByRole('heading', { name: 'Confirmed activity' }) }).getByRole('listitem');
  async function open(changes) {
    await page.goto(origin);
    await page.evaluate(([ids, changes]) => {
      const assets = [{ kind: 'fungible', assetId: '0x4cbdcaffe75f0a317482224dae6436', amount: '1000' }];
      Object.assign(window.signing, changes, { history: ids.map((noteId, index) => ({ nonce: 3 - index, status: 'canonical',
        timestamp: '2026-01-01T12:00:00Z', decodeWarnings: [], inputNotes: [],
        outputNotes: [{ noteId, tag: 'p2id', noteType: index === 1 ? 'public' : 'private', assets, recipient: '0x' + '55'.repeat(15) }] })) });
    }, [ids, changes]);
    await button('Connect to Miden').click();
  }
  const change = (changes, event) => page.evaluate(([changes, event]) => {
    Object.assign(window.signing, changes);
    (event === 'focus' ? window : document).dispatchEvent(new Event(event));
  }, [changes, event]);
  // Each check names the payments it asked about, in order. The public one is never among them.
  async function asked(expected) {
    await page.waitForFunction(count => window.signing.claimChecks.length >= count, expected.length);
    assert.deepEqual(await page.evaluate(() => window.signing.claimChecks.splice(0)), expected);
  }
  // The payer can still download the note of a claimed payment.
  async function claimed(...expected) {
    if (expected.length) await rows.filter({ hasText: 'Claimed by the recipient' }).nth(expected.length - 1).waitFor();
    assert.deepEqual(await rows.evaluateAll(rows => rows.map(row => [...row.querySelectorAll('.note-actions > *')].map(item => item.textContent))),
      ids.map((id, index) => index === 1 ? [] : [expected.includes(id) ? 'Claimed by the recipient' : 'Deliver note', 'Download note file']));
  }

  // The claim replaces the delivery.
  await page.goto(origin);
  await page.evaluate(id => localStorage.setItem('gotty:delivered-notes/v1/' + id, '2026-01-02T12:00:00Z'), ids[2]);
  await open({ claimed: [ids[2]] });
  await claimed(ids[2]);
  await asked(payments);
  // A claim is final, so a reload keeps it without asking again.
  await open({ claimed: [] });
  await asked([payments[0]]);
  await claimed(ids[2]);
  // The user comes back after the recipient claimed.
  await change({ claimed: [ids[0]] }, 'focus');
  await claimed(ids[0], ids[2]);
  await asked([payments[0]]);
  await change({}, 'focus');
  await asked([]);

  // A failed lookup leaves other notes eligible. A hidden page asks nothing.
  await page.evaluate(() => localStorage.clear());
  await open({ claimFailure: true });
  await asked(payments);
  await page.evaluate(() => Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' }));
  await change({ claimFailure: false, claimed: ids }, 'visibilitychange');
  await asked([]);
  await claimed();
  assert.equal(await page.getByRole('alert').count(), 0);
  // A browser that blocks storage still shows the claims.
  await page.evaluate(() => {
    delete document.visibilityState;
    Storage.prototype.getItem = Storage.prototype.setItem = () => { throw new DOMException('private fixture', 'SecurityError'); };
  });
  await change({}, 'visibilitychange');
  await claimed(ids[0], ids[2]);
  await asked(payments);
  await change({}, 'focus');
  await asked([]);

  // An open dialog pauses the checks, so they never compete with a payment for Guardian's requests.
  await open({});
  await asked(payments);
  await rows.first().getByRole('button', { name: 'Deliver note' }).click();
  await change({ claimed: ids }, 'focus');
  await asked([]);
  await claimed();
  // Another tab finds the claim first. This dialog must not hand over the note.
  const dialog = page.getByRole('dialog');
  await page.evaluate(id => localStorage.setItem('gotty:claimed-notes/v1/' + id, 'true'), ids[0]);
  await dialog.getByRole('button', { name: 'Deliver note' }).click();
  await dialog.getByRole('alert').filter({ hasText: 'The recipient has already claimed this note.' }).waitFor();
  await asked([]);
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await claimed(ids[0], ids[2]);
  await asked([payments[1]]);
  // The recipient no longer needs the file.
  await change({ noteFile: { nonce: 3, noteId: ids[0], assets: [{ faucetId: '0x' + '44'.repeat(15) }], bytes: [1] } }, 'focus');
  await Promise.all([page.waitForEvent('download'), rows.first().getByRole('button', { name: 'Download note file' }).click()]);
  await page.getByText('Note file downloaded.', { exact: true }).waitFor();

  // An action takes over from a check in progress.
  await page.evaluate(() => localStorage.clear());
  await open({ claimPending: true });
  await asked([payments[0]]);
  const signal = await page.evaluateHandle(() => window.signing.claimSignal);
  await change({}, 'focus');
  await asked([]);
  await button('Refresh').click();
  await asked([payments[0]]);
  assert.equal(await signal.evaluate(({ aborted }) => aborted), true);

  // The ten-read budget rotates past a persistent failure to reach older payments.
  await open({});
  await asked(payments);
  const many = Array.from({ length: 12 }, (_, index) => [30 - index, '0x' + index.toString(16).padStart(64, '0')]);
  await page.evaluate(many => {
    const [{ outputNotes: [note], ...entry }] = window.signing.history;
    window.signing.history = many.map(([nonce, noteId]) => ({ ...entry, nonce, outputNotes: [{ ...note, noteId }] }));
    window.signing.failingNote = many[0][1];
    window.signing.claimed = [many[11][1]];
  }, many);
  await button('Refresh').click();
  await asked(many.slice(0, 10));
  await change({}, 'focus');
  await asked([...many.slice(10), ...many.slice(0, 8)]);
  await rows.last().getByText('Claimed by the recipient').waitFor();
  await change({}, 'focus');
  await asked([...many.slice(8, 11), ...many.slice(0, 7)]);
  assert.deepEqual(await page.evaluate(() => [window.signing.signatures, window.signing.submissions]), [0, 0]);
});

test('the demo delivers a private note once it confirms and follows the last choice', async t => {
  const { page, origin, button } = await dynamicFixture(t);
  page.setDefaultTimeout(5000);
  const deliveries = () => page.evaluate(() => window.signing.deliveries);
  const noteId = '0x' + '16'.padStart(64, '0');
  const sent = role => page.getByRole(role).filter({ hasText: { status: 'Private payment sent', alert: 'The transaction was interrupted' }[role] }).waitFor();
  // Reopening an unfinished payment can bring back the same note. The simulated session always does.
  for (const [delivered, ...reviews] of [
    [true, { deliver: true, outcome: 'lost' }],
    [true, { deliver: true, outcome: 'unproved', retry: true }],
    [false, { deliver: true, outcome: 'unproved' }],
    [true, { deliver: false }, { deliver: true }],
    [false, { deliver: true }, { deliver: false }],
  ]) {
    await page.goto(origin);
    await page.evaluate(() => { localStorage.clear(); window.signing.balance = 2_000n; });
    await button('Connect to Miden').click();
    for (const { deliver, outcome, retry } of reviews) {
      await page.evaluate(outcome => { window.signing.outcome = outcome; }, outcome);
      await button('Send').click();
      await page.getByLabel('Note visibility').selectOption('private');
      await page.getByLabel('Recipient address').fill('mtst1fixture');
      await page.getByLabel('Amount in whole base units').fill('1000');
      await button('Review transfer').click();
      await page.getByText('Anyone can read its amount, token, sender and recipient there.', { exact: false }).waitFor();
      const relay = page.getByLabel('Deliver the note through Note Transport');
      assert.equal(await relay.isChecked(), true);
      await relay.setChecked(deliver);
      await button('Continue to review').click();
      await page.getByText(deliver ? 'Gotty delivers this private note' : 'Your recipient needs a file to claim this private note.', { exact: false }).waitFor();
      await button('Authorize with wallet').click();
      await sent(outcome ? 'alert' : 'status');
      if (retry) {
        await button('Retry proof').click();
        await button('Retry proof').waitFor({ state: 'detached' });
      }
    }
    assert.deepEqual(await deliveries(), [], 'nothing leaves before the payment confirms');

    await page.evaluate(noteId => {
      window.signing.history = [{ nonce: 3, status: 'canonical', timestamp: '2026-01-01T12:00:00Z', decodeWarnings: [], inputNotes: [], outputNotes: [
        { noteId, tag: 'p2id', noteType: 'private', recipient: '0x' + '55'.repeat(15), assets: [{ kind: 'fungible', assetId: '0x4cbdcaffe75f0a317482224dae6436', amount: '1000' }] }] }];
    }, noteId);
    for (let refreshes = 0; refreshes < 2; refreshes++) {
      await button('Refresh').click();
      await button(delivered ? 'Deliver again' : 'Deliver note').and(page.locator(':enabled')).waitFor();
    }
    assert.deepEqual([reviews, await deliveries()], [reviews, delivered ? [[3, noteId]] : []]);
  }
});

test('consecutive Dynamic signatures wait for a fresh authenticator code without submitting or delaying other methods', async t => {
  const { page, origin, button, challenge, verify, input, sign } = await dynamicFixture(t);
  page.setDefaultTimeout(4000);
  const timer = challenge.getByRole('timer');
  const counts = () => page.evaluate(() => [window.signing.connectionChecks, window.signing.signatures, window.signing.submissions]);
  async function connect(methods) {
    await page.goto(origin);
    await page.evaluate(methods => Object.assign(window.signing, { verifyConnection: true, methods }), methods);
    await button('Connect to Miden').click();
    await challenge.getByText('Identify your signing wallet.').waitFor();
  }
  await page.clock.setFixedTime(new Date('2026-01-01T00:00:24.000Z'));
  await connect(['totp', 'totp', 'totp']);
  await challenge.getByText(/Use a fresh code for each signature/).waitFor();
  await sign();
  await challenge.getByText('Connect your Miden account to Guardian.').waitFor();
  assert.equal((await timer.innerText()).trim(), 'Next code expected in 6 seconds.');
  assert.equal(await input.count(), 0);
  assert.equal(await verify.count(), 0);
  await page.clock.setFixedTime(new Date('2026-01-01T00:00:29.000Z'));
  await timer.filter({ hasText: 'Next code expected in 1 second.' }).waitFor();
  assert.equal(await input.count(), 0);
  assert.deepEqual(await counts(), [1, 1, 0]);
  await page.clock.setFixedTime(new Date('2026-01-01T00:00:30.000Z'));
  await input.waitFor();
  assert.equal(await input.inputValue(), '');
  assert.deepEqual(await counts(), [1, 1, 0]);
  await sign();
  await challenge.getByText('Authorize this session to recover your Miden account.').waitFor();
  await timer.waitFor();
  await button('My code has changed').click();
  assert.deepEqual(await counts(), [2, 2, 0]);
  await page.evaluate(() => { window.signing.verificationFailure = 'invalid'; });
  await sign();
  assert.equal((await challenge.getByRole('alert').innerText()).trim(),
    'Dynamic could not verify this code. If you already used it, wait for the code to change and enter the new one.');
  assert.equal(await input.inputValue(), '');
  assert.equal(await timer.count(), 0);
  assert.deepEqual(await counts(), [3, 2, 0]);
  await page.evaluate(() => { window.signing.verificationFailure = undefined; });
  await sign();
  await page.getByText('Pilot diagnostics').waitFor();
  assert.deepEqual(await counts(), [4, 3, 0]);

  // Recovery and payment are separate operations in the same signed-in session.
  await button('Claim').click();
  await button('Authorize with wallet').click();
  await challenge.getByText('Authorize this note claim.').waitFor();
  assert.equal((await timer.innerText()).trim(), 'Next code expected in 30 seconds.');
  assert.equal(await input.count(), 0);
  await challenge.getByRole('button', { name: 'Close' }).click();
  await challenge.waitFor({ state: 'detached' });
  assert.equal(await page.evaluate(() => window.signing.challenges), 0);
  assert.deepEqual(await counts(), [4, 3, 0]);

  await connect(['totp', 'email', 'passkey']);
  await sign();
  await button('Send code').click();
  await challenge.getByLabel('Verification code from your email').waitFor();
  await sign();
  await challenge.getByText('Approve the signature with your passkey.').waitFor();
  await sign({ passkey: true });
  await page.getByText('Pilot diagnostics').waitFor();
  assert.deepEqual(await counts(), [3, 3, 0]);

  await connect(['totp', 'totp', 'totp']);
  await page.clock.setFixedTime(new Date('2026-01-01T00:00:59.000Z'));
  await page.evaluate(() => { window.signing.holdVerification = true; });
  await sign();
  await page.getByRole('button', { name: 'Verifying…' }).waitFor();
  assert.equal(await input.inputValue(), '');
  await page.clock.setFixedTime(new Date('2026-01-01T00:01:01.000Z'));
  await page.evaluate(() => { window.signing.holdVerification = false; window.signing.releaseVerification(); });
  await challenge.getByText('Connect your Miden account to Guardian.').waitFor();
  assert.equal(await timer.count(), 0);
  await sign();
  await timer.waitFor();
  await challenge.getByRole('button', { name: 'Close' }).click();
  await button('Connect to Miden').waitFor();
  assert.equal(await challenge.count(), 0);
  assert.deepEqual(await counts(), [2, 2, 0]);

  // Canceling the next prompt does not make the last accepted code usable again.
  await button('Connect to Miden').click();
  await challenge.getByText('Identify your signing wallet.').waitFor();
  assert.equal((await timer.innerText()).trim(), 'Next code expected in 29 seconds.');
  assert.equal(await input.count(), 0);
  assert.deepEqual(await counts(), [2, 2, 0]);
  await challenge.getByRole('button', { name: 'Close' }).click();

  // An old request may resolve after cancellation. It must not finish or delay its replacement.
  await connect(['totp', 'totp', 'totp']);
  await page.evaluate(() => { window.signing.holdVerification = true; });
  await sign();
  await page.getByRole('button', { name: 'Verifying…' }).waitFor();
  await challenge.getByRole('button', { name: 'Close' }).click();
  await page.evaluate(() => { window.signing.holdVerification = false; window.signing.releaseVerification(); });
  await button('Connect to Miden').click();
  await challenge.getByText('Identify your signing wallet.').waitFor();
  await input.waitFor();
  assert.equal(await input.inputValue(), '');
  assert.equal(await timer.count(), 0);
  assert.deepEqual(await counts(), [1, 0, 0]);
  await challenge.getByRole('button', { name: 'Close' }).click();
});

test('Dynamic sign-in MFA is separate from wallet access and carries the authenticator wait to the first signature', async t => {
  const { page, origin, button, challenge, sign, input } = await dynamicFixture(t);
  page.setDefaultTimeout(4000);
  const login = button('Verify sign-in');
  const connect = button('Connect to Miden');
  const walletActivity = () => page.evaluate(() => {
    const { profileReads, lookups, creations, connections, signatures, submissions } = window.signing;
    return [profileReads, lookups, creations, connections, signatures, submissions];
  });
  const idle = [0, 0, 0, 0, 0, 0];
  await page.clock.setFixedTime(new Date('2026-01-01T00:00:24.000Z'));
  await page.goto(origin + '?login');
  await login.waitFor();
  assert.equal(await connect.count(), 0);
  await page.evaluate(() => { window.setup.paired = true; });
  await login.click();
  await challenge.getByText('Finish signing in to Dynamic.', { exact: true }).waitFor();
  assert.doesNotMatch(await challenge.innerText(), /approve|signature|authorize/i);
  await challenge.getByRole('button', { name: 'Close' }).click();
  await login.click();
  await page.evaluate(() => { window.setup.invalid = true; });
  await sign();
  assert.match(await challenge.getByRole('alert').innerText(), /wait for the code to change/i);
  assert.equal(await input.inputValue(), '');
  assert.deepEqual(await walletActivity(), idle);
  await page.evaluate(() => { window.setup.invalid = false; window.setup.delayLogin = true; });
  await sign();
  assert.equal(await challenge.getByRole('button', { name: 'Close' }).count(), 0);
  await page.keyboard.press('Escape');
  assert.equal(await challenge.isVisible(), true);
  await page.evaluate(() => window.setup.release());
  await connect.waitFor();
  assert.deepEqual(await walletActivity(), idle);
  assert.equal(await page.evaluate(() => window.signing.metrics.verificationPrompts), 0);
  assert.deepEqual(await page.evaluate(() => [window.setup.registers, window.setup.verifies, window.setup.emails]), [0, 2, 0]);
  await page.evaluate(() => Object.assign(window.signing, { verifyConnection: true, methods: ['totp', 'passkey', 'passkey'] }));
  await connect.click();
  await challenge.getByText('Identify your signing wallet.').waitFor();
  assert.equal(await challenge.getByRole('timer').innerText(), 'Next code expected in 6 seconds.');
  assert.equal(await input.count(), 0);
  assert.deepEqual(await walletActivity(), [1, 1, 0, 1, 0, 0]);
  await page.clock.setFixedTime(new Date('2026-01-01T00:00:30.000Z'));
  await sign();
  await challenge.getByText('Connect your Miden account to Guardian.').waitFor();
  await sign({ passkey: true });
  await challenge.getByText('Authorize this session to recover your Miden account.').waitFor();
  await sign({ passkey: true });
  await page.getByText('Pilot diagnostics').click();
  for (const label of ['Signing verification prompts', 'Wallet signatures']) {
    assert.equal(await page.getByText(label, { exact: true }).locator('..').locator('dd').innerText(), '3');
  }

  await page.goto(origin + '?login');
  await page.evaluate(() => { window.setup.other = true; });
  await login.click();
  await challenge.getByText('Use your passkey to sign in.').waitFor();
  await sign({ passkey: true });
  await connect.waitFor();
  assert.equal(await page.evaluate(() => window.setup.passkeyUsed), true);
  assert.deepEqual(await walletActivity(), idle);

  await page.goto(origin + '?login');
  await login.click();
  assert.match(await page.getByRole('alert').innerText(), /verification method/i);
  await page.evaluate(() => Object.assign(window.setup, { paired: true, switchSession: true }));
  await login.click();
  await page.getByRole('alert').filter({ hasText: 'Your sign-in changed' }).waitFor();
  assert.equal(await challenge.count(), 0);
  assert.equal(await page.evaluate(() => window.setup.verifies), 0);
  await page.goto(origin + '?login');
  await page.evaluate(() => Object.assign(window.setup, { paired: true, stillRequired: true }));
  await login.click();
  await sign();
  assert.match(await page.getByRole('alert').innerText(), /sign-in verification/i);
  assert.equal(await connect.count(), 0);
  assert.deepEqual(await walletActivity(), idle);
});

test('a new Dynamic sign-in requirement retires an in-progress wallet choice or signature', async t => {
  const { page, origin, button, challenge } = await dynamicFixture(t);
  page.setDefaultTimeout(4000);
  for (const selecting of [true, false]) {
    await page.goto(origin);
    await page.evaluate(choosing => {
      window.setup.paired = true;
      if (choosing) window.signing.failure = 'multiple';
      else window.signing.verifyConnection = true;
    }, selecting);
    await button('Connect to Miden').click();
    const prompt = selecting ? page.getByRole('dialog', { name: 'Choose an EVM wallet' }) : challenge;
    await prompt.waitFor();
    await page.evaluate(() => window.signing.updateUser({ needsMfa: true }));
    await prompt.waitFor({ state: 'detached' });
    await button('Verify sign-in').click();
    await challenge.getByText('Finish signing in to Dynamic.').waitFor();
    assert.deepEqual(await page.evaluate(() => [window.signing.signatures, window.signing.submissions,
      window.signing.metrics.verificationPrompts]), [0, 0, selecting ? 0 : 1]);
    await button('Close').click();
  }
});

test('a missing signer module offers a manual reload without retrying the wallet', async t => {
  const { page, origin, button, faults } = await dynamicFixture(t);
  page.setDefaultTimeout(5000);
  await page.goto(origin);
  const connect = button('Connect to Miden');
  await page.evaluate(() => { window.signing.failure = 'signerNetwork'; });
  await connect.click();
  await page.getByRole('alert').filter({ hasText: /identifying your signer.*network/i }).waitFor();
  assert.equal(await button('Reload Gotty').count(), 0);

  const signerModule = /\/assets\/signer-[\w-]+\.js$/;
  await page.route(signerModule, route => route.fulfill({ status: 404, body: 'Not Found' }));
  await page.evaluate(() => { window.signing.failure = 'missingModule'; });
  const missing = page.waitForResponse(response => signerModule.test(response.url()) && response.status() === 404);
  await connect.click();
  await missing;
  await page.getByRole('alert').filter({ hasText: /wallet module/i }).waitFor();
  assert.match(faults.shift() ?? '', /^Failed to load resource: .*404/);
  assert.equal(await connect.count(), 0);
  const counts = () => page.evaluate(() => [window.signing.connections, window.signing.signatures, window.signing.submissions]);
  assert.deepEqual(await counts(), [2, 0, 0]);
  await button('Reload Gotty').click();
  await connect.waitFor();
  assert.deepEqual(await counts(), [0, 0, 0]);
});

test('a replaced Dynamic login retires pending and connected wallets without approving anything', async t => {
  const { page, origin, button, challenge } = await dynamicFixture(t);
  page.setDefaultTimeout(5000);
  for (const pending of [true, false]) {
    await page.goto(origin);
    await page.evaluate(wait => {
      window.setup.paired = true;
      window.signing.verifyConnection = wait;
    }, pending);
    await button('Connect to Miden').click();
    const previous = pending ? challenge : page.getByText('Pilot diagnostics');
    await previous.waitFor();
    await page.evaluate(() => window.signing.updateUser({ sessionId: 'replacement' }));
    await previous.waitFor({ state: 'detached' });
    await button('Connect to Miden').waitFor();
    assert.equal(await page.evaluate(() => window.signing.submissions), 0);
  }
});

test('Dynamic sign-in offers both registered methods and checks the session again on submit', async t => {
  const { page, origin, button, challenge, sign, verify, input } = await dynamicFixture(t);
  page.setDefaultTimeout(4000);
  for (const passkey of [false, true]) {
    await page.goto(origin + '?login');
    await page.evaluate(() => Object.assign(window.setup, { paired: true, other: true }));
    for (const changed of [true, false]) {
      await button('Verify sign-in').click();
      await page.getByRole('dialog', { name: 'Choose how to sign in' }).waitFor();
      await button(passkey ? 'Passkey' : 'Authenticator app').click();
      await challenge.getByText('Finish signing in to Dynamic.').waitFor();
      if (changed) {
        await page.evaluate(() => window.signing.updateUser({ sessionId: 'replacement' }));
        if (!passkey) await input.fill('000000');
        await verify.click();
        await challenge.getByRole('alert').filter({ hasText: 'Your sign-in changed' }).waitFor();
        assert.deepEqual(await page.evaluate(() => [window.setup.verifies, !!window.setup.passkeyUsed]), [0, false]);
        await button('Close').click();
      } else {
        await sign({ passkey });
        await button('Connect to Miden').waitFor();
        assert.deepEqual(await page.evaluate(() => [window.setup.verifies, !!window.setup.passkeyUsed, window.signing.connections,
          window.signing.metrics.verificationPrompts]), [passkey ? 0 : 1, passkey, 0, 0]);
      }
    }
  }
});

test('completed Dynamic profile steps refresh on embedded, external and reconnect paths', async t => {
  const { page, origin, button } = await dynamicFixture(t);
  page.setDefaultTimeout(4000);
  for (const path of ['embedded', 'external', 'reconnect']) {
    for (const pending of ['fields', 'backup']) {
      await page.goto(origin + '?' + path);
      if (path === 'reconnect') {
        await button('Connect to Miden').click();
        await page.getByText('Pilot diagnostics').waitFor();
        await page.evaluate(kind => kind === 'fields' ? window.signing.endSession() : window.signing.suspend(), pending);
        await button('Reconnect to Miden').waitFor();
        await page.getByText(pending === 'fields' ? /^Your Miden session expired\./ : 'The browser suspended this page.').waitFor();
      }
      await page.evaluate(kind => {
        window.setup.pending = kind === 'backup';
        window.signing.completedElsewhere = true;
        window.signing.updateUser({ missingFields: kind === 'fields' ? [{ name: 'email' }] : [] });
      }, pending);
      await button(path === 'reconnect' ? 'Reconnect to Miden' : 'Connect to Miden').click();
      await page.getByText('Pilot diagnostics').waitFor();
      assert.deepEqual(await page.evaluate(() => [window.signing.profileReads, window.signing.lookups, window.signing.creations,
        window.signing.connections, window.signing.authRefreshes]),
      [path === 'reconnect' ? 2 : 1, path === 'external' ? 0 : 1, 0, path === 'reconnect' ? 2 : 1, 0]);
    }
  }
});

test('Dynamic embedded wallet lookup refreshes the profile without rotating the session or reusing stale credentials', async t => {
  const { page, origin, button, challenge } = await dynamicFixture(t);
  page.setDefaultTimeout(4000);
  const counts = () => page.evaluate(() => {
    const { authRefreshes, profileReads, lookups, creations, connections, signatures } = window.signing;
    return { authRefreshes, profileReads, lookups, creations, connections, signatures };
  });
  const stopped = { authRefreshes: 0, profileReads: 1, lookups: 0, creations: 0, connections: 0, signatures: 0 };
  // Another tab already created this wallet. A full session refresh would fail.
  await page.goto(origin);
  await page.evaluate(() => Object.assign(window.signing, { staleWalletList: true, verifyConnection: true, methods: ['totp'] }));
  await button('Connect to Miden').click();
  await challenge.getByText('Identify your signing wallet.').waitFor();
  await challenge.getByLabel('Verification code from your authenticator app').waitFor();
  assert.deepEqual(await counts(), { ...stopped, lookups: 1, connections: 1 });
  await challenge.getByRole('button', { name: 'Close' }).click();

  for (const failure of ['profile', 'missingProfile', 'deviceAfterRead', 'mfaAfterRead', 'fieldsAfterRead', 'backup']) {
    await page.goto(origin);
    await page.evaluate(value => { window.signing.failure = value; window.setup.pending = value === 'backup'; }, failure);
    await button('Connect to Miden').click();
    const message = await page.getByRole('alert').innerText();
    assert.doesNotMatch(message, /private fixture|review the transaction/i);
    if (failure === 'profile') assert.match(message, /Dynamic profile.*sign in again/i);
    if (failure === 'missingProfile') assert.match(message, /could not confirm this account/i);
    if (failure === 'deviceAfterRead') assert.match(message, /verify this device.*email/i);
    if (failure === 'backup') assert.match(message, /recovery codes.*if available, open Set up authenticator/i);
    if (failure === 'fieldsAfterRead') assert.match(message, /requires this profile information.*: email\./i);
    if (failure === 'mfaAfterRead') await button('Verify sign-in').waitFor();
    assert.deepEqual(await counts(), stopped, failure);
  }

  await page.goto(origin);
  await page.evaluate(() => { window.signing.failure = 'switched'; });
  await button('Connect to Miden').click();
  await page.waitForFunction(() => window.signing.profileReads === 1 && !document.querySelector('button.connect').disabled);
  assert.equal(await page.getByRole('alert').count(), 0);
  assert.deepEqual(await counts(), stopped);
});

test('Dynamic keeps a signed claim after local prover startup fails until the user resumes it again', async t => {
  const { page, origin, button, sign } = await dynamicFixture(t);
  page.setDefaultTimeout(5000);
  await page.goto(origin);
  await page.getByLabel('Transaction proving').selectOption('local');
  await button('Connect to Miden').click();
  await page.evaluate(() => { window.signing.outcome = 'unpublished'; });
  await button('Claim').click();
  await button('Authorize with wallet').click();
  await sign();
  await page.evaluate(() => window.signing.lateResponse());
  const counts = () => page.evaluate(() => {
    const { metrics, signatures, resumes, submissions } = window.signing;
    return [metrics.authorizations, signatures, resumes, submissions];
  });
  const resume = button('Resume signed approval');
  await resume.click();
  await page.getByRole('dialog').getByRole('alert').filter({ hasText: /Local proving/ }).waitFor();
  assert.deepEqual(await counts(), [1, 1, 1, 0]);
  await resume.click();
  await page.getByRole('dialog').waitFor({ state: 'detached' });
  assert.deepEqual(await counts(), [1, 1, 2, 1]);
});

test('Dynamic demo explains signing prompts and isolates cancellation, retry and interrupted submission', async t => {
  const { page, origin, button, challenge, input, sign } = await dynamicFixture(t);
  async function start() {
    await button('Claim').click();
    await button('Authorize with wallet').click();
    await challenge.getByText('Authorize this note claim.').waitFor();
    await challenge.getByLabel('Verification code from your authenticator app').waitFor();
    assert.equal(await input.inputValue(), '');
    await sign();
  }
  const counts = () => page.evaluate(() => [window.signing.signatures, window.signing.submissions]);
  const diagnostics = page.locator('details.diagnostics');
  const metric = label => diagnostics.getByText(label, { exact: true }).locator('..').locator('dd').innerText();
  await page.goto(origin + '?device');
  await page.evaluate(() => { window.signing.failure = 'device'; });
  await button('Check device verification').click();
  await page.getByText('Checking device verification with Dynamic…', { exact: true }).waitFor({ timeout: 3000 });
  await page.evaluate(() => window.signing.releaseDeviceCheck());
  assert.match(await page.getByRole('alert').innerText({ timeout: 3000 }), /Unable to verify this device/);
  assert.deepEqual(await page.evaluate(() => [window.signing.authRefreshes, window.signing.profileReads]), [1, 0]);
  await page.goto(origin);
  const connect = button('Connect to Miden');
  await connect.waitFor();
  assert.equal(await button('Set up authenticator').count(), 0);
  const connections = () => page.evaluate(() => window.signing.connections);
  let expectedConnections = 0;
  for (const [failure, expected] of [
    ['wallet', /refreshing your dynamic profile.*sign in again/i],
    ['network', /refreshing your dynamic profile.*network/i],
    ['lookup', /checking your embedded EVM wallet/i],
    ['missing', /^No verified embedded EVM wallet was found during lookup\. Try connecting again\.$/],
    ['creation', /creating your embedded EVM wallet.*required verification/i],
    ['identity', /identifying your signer.*embedded wallet/i],
    ['onboarding', /identifying your signer.*required verification/i],
    ['rate', /identifying your signer.*wait/i],
    ['guardian', /Guardian.*network/i],
    ['recovery', /recovering your Miden account/i],
    ['rejected', /^Wallet request canceled\.$/],
    ['known', /^Select a verified wallet\.$/],
  ]) {
    await page.evaluate(value => { window.signing.failure = value; }, failure);
    await connect.click();
    const message = (await page.getByRole('alert').innerText({ timeout: 3000 })).trim();
    assert.match(message, expected);
    assert.doesNotMatch(message, /private fixture|review the transaction/i);
    assert.equal(await connect.isEnabled(), true);
    if (!['network', 'wallet', 'lookup', 'creation', 'missing'].includes(failure)) expectedConnections++;
    assert.equal(await connections(), expectedConnections, failure);
    assert.deepEqual(await counts(), [0, 0]);
  }
  assert.equal(await page.evaluate(() => window.signing.creations), 1);
  await page.evaluate(() => { window.signing.failure = 'multiple'; });
  await connect.click();
  const chooser = page.getByRole('dialog', { name: 'Choose an EVM wallet' });
  await chooser.waitFor();
  await page.getByText('Waiting for you to choose a wallet…', { exact: true }).waitFor({ timeout: 3000 });
  await chooser.getByRole('button', { name: 'Close' }).click();
  await connect.waitFor();
  assert.equal(await connections(), expectedConnections);
  assert.deepEqual(await counts(), [0, 0]);
  await page.evaluate(() => { window.signing.failure = 'client'; });
  await connect.click();
  assert.match(await page.getByRole('alert').innerText({ timeout: 3000 }), /starting miden after the wallet signature.*storage is full/i);
  assert.deepEqual(await counts(), [1, 0]);
  await page.evaluate(() => { window.signing.failure = undefined; });
  await connect.click();
  await page.getByText('Pilot diagnostics').click();
  assert.equal(await connections(), expectedConnections + 2);
  assert.equal(await metric('Errors · Refreshing your Dynamic profile'), '2');
  assert.equal(await metric('Errors · Starting Miden after the wallet signature'), '1');
  await page.reload();
  await connect.waitFor();
  await page.evaluate(() => { window.signing.verifyConnection = true; });
  await connect.click();
  await challenge.getByText('Identify your signing wallet.').waitFor();
  await button('Send code').click();
  for (const [failure, guidance] of [
    ['expired', 'Dynamic could not complete verification. Try again.'],
    ['invalid', 'Dynamic could not verify the code. Check the current code and try again.'],
    ['limited', 'Too many verification attempts. Wait before trying again.'],
  ]) {
    await page.evaluate(value => { window.signing.verificationFailure = value; }, failure);
    await sign();
    await challenge.getByText(guidance, { exact: true }).waitFor({ timeout: 3000 });
    assert.equal((await challenge.getByRole('alert').innerText()).trim(), guidance);
    assert.equal(await input.inputValue(), '');
    assert.deepEqual(await counts(), [0, 0]);
  }
  await page.evaluate(() => { window.signing.verificationFailure = undefined; });
  await challenge.getByRole('button', { name: 'Close' }).click();
  await challenge.waitFor({ state: 'detached' });
  assert.deepEqual(await counts(), [0, 0]);
  await connect.click();
  for (const purpose of ['Identify your signing wallet.', 'Connect your Miden account to Guardian.', 'Authorize this session to recover your Miden account.']) {
    await challenge.getByText(purpose).waitFor();
    await button('Send code').click();
    await challenge.getByLabel('Verification code from your email').waitFor();
    assert.equal(await input.inputValue(), '');
    await sign();
  }
  await page.getByText('Pilot diagnostics').click();
  assert.equal(await page.getByRole('alert').count(), 0);
  assert.equal(await metric('Time to first receipt, including pauses'), '—');
  assert.equal(await metric('Signing verification prompts'), '3');
  assert.equal(await metric('Wallet signatures'), '3');
  assert.equal(await metric('Authorizations requested'), '0');
  assert.deepEqual(await counts(), [3, 0]);

  await page.evaluate(() => { window.signing.expiredReview = true; });
  await button('Claim').click();
  await page.getByText('Authorization expired. Review the transaction again.').waitFor();
  await page.reload();
  await connect.waitFor();
  await page.evaluate(() => { window.signing.expiredSync = true; });
  await connect.click();
  await page.getByText(/Account connected. Select Refresh/).waitFor();
  const recallable = button('Review recallable payment');
  await page.getByText('Recallable USDCx payments', { exact: true }).click();
  assert.equal(await recallable.isDisabled(), true);
  assert.equal(await page.getByLabel('Import funding record').isEnabled(), true);
  await page.evaluate(() => { window.signing.expiredSync = false; });
  await button('Refresh').click();
  await page.getByText('Last synced Miden block 105.').waitFor();
  assert.equal(await recallable.isEnabled(), true);

  // A separate connection can reach claim review without any signing challenge.
  await page.reload();
  await button('Connect to Miden').click();
  await start();
  await page.waitForFunction(() => window.signing.lateResponse);
  assert.equal(await challenge.getByRole('button', { name: 'Verifying…' }).isDisabled(), true);
  await challenge.getByRole('button', { name: 'Close' }).click();
  await challenge.waitFor({ state: 'detached' });
  assert.deepEqual(await counts(), [0, 0]);

  await start();
  await challenge.getByText('Synthetic response timeout').waitFor();
  await page.evaluate(async () => {
    window.signing.lateResponse();
    await new Promise(requestAnimationFrame);
  });
  assert.equal(await challenge.isVisible(), true);
  assert.deepEqual(await counts(), [0, 0]);
  assert.equal(await input.inputValue(), '');
  await sign();
  await page.waitForFunction(() => window.signing.finishProof);
  await button('Generating the transaction proof…').waitFor();
  await page.evaluate(() => window.signing.finishProof());
  await page.waitForFunction(() => window.signing.finishSubmission);
  await button('Submitting to Miden…').waitFor();
  await page.evaluate(() => { window.signing.expiredSync = true; window.signing.finishSubmission(); });
  await page.getByText('Unable to confirm the transaction status. Select Refresh to check again.').waitFor();
  assert.equal(await button('Claim').isDisabled(), true);
  await page.getByText('Recallable USDCx payments', { exact: true }).click();
  assert.equal(await recallable.isDisabled(), true);
  assert.equal(await page.getByLabel('Import funding record').isEnabled(), true);
  await page.evaluate(() => { window.signing.expiredSync = false; });
  await button('Refresh').click();
  await page.getByText(/saved approval window closed at block 130/i).waitFor();
  assert.equal(await button('Claim').isDisabled(), true);
  assert.equal(await recallable.isDisabled(), true);
  assert.deepEqual(await counts(), [1, 1]);

  await page.getByText('Pilot diagnostics').click();
  assert.equal(await metric('Signing verification prompts'), '2');
  assert.equal(await metric('Wallet signatures'), '1');
  assert.equal(await metric('Authorizations requested'), '2');
  assert.equal(await metric('Transaction proving'), 'Remote prover');
  assert.match(await metric('Last proof stage'), /^\d+\.\d s$/);
  assert.match(await metric('Last submission stage'), /^\d+\.\d s$/);
  assert.equal(await metric('Errors · Submitting to Miden'), '1');
});

test('Fund account lists only Testnet routes and recovers the original Agglayer ETH deposit and claim', async t => {
  const { page, origin, button } = await dynamicFixture(t);
  page.setDefaultTimeout(10000);
  await page.setViewportSize({ width: 360, height: 800 });
  const dialog = page.getByRole('dialog', { name: 'Fund account' });
  async function connect(reload = false) {
    if (reload) await page.reload();
    else await page.goto(origin + '?external&bridge&eth');
    await page.addStyleTag({ path: fileURLToPath(new URL('../../demo/src/styles.css', import.meta.url)) });
    await button('Connect to Miden').click();
    await button(reload ? 'View deposit' : 'Fund account').click();
  }
  await connect();
  const routes = dialog.getByLabel('Funding route');
  await routes.waitFor();
  const options = await routes.locator('option').allTextContents();
  assert.equal(options.length, 10);
  assert.equal(options.filter(name => /Circle/.test(name)).length, 4);
  assert.equal(options.filter(name => /Agglayer/.test(name)).length, 2);
  assert.equal(options.filter(name => /Epoch/.test(name)).length, 4);
  assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth));
  // A failed remote quote never reaches the wallet or consumes the recovery slot.
  for (const [route, service] of [['circle:sepolia', 'iris-api-sandbox.circle.com'], ['epoch:sepolia:usdc', 'testnet-dev.epochprotocol.xyz']]) {
    await routes.selectOption(route + ':miden-testnet:v1');
    await dialog.getByLabel('Amount (USDC)').fill('1');
    await button('Review deposit').click();
    await page.waitForFunction(host => sessionStorage.service === host, service);
    await dialog.getByRole('alert').waitFor();
    assert.equal(await page.evaluate(() => sessionStorage.prompts), undefined);
  }
  await routes.selectOption('agglayer:sepolia:eth:miden-testnet:v1');
  await dialog.getByLabel('Amount (ETH)').fill('1.000000001');
  await button('Review deposit').click();
  await dialog.getByText(/at most 8 decimal/).waitFor();
  await dialog.getByLabel('Amount (ETH)').fill('1');
  await button('Review deposit').click();
  await button('Deposit ETH').click();
  await dialog.getByLabel('Original Sepolia transaction hash').waitFor();
  await connect(true);
  await dialog.getByLabel('Original Sepolia transaction hash').fill('0x' + '2'.padStart(64, '0'));
  await button('Recover from hash').click();
  await dialog.getByText(/Waiting for the exact Agglayer/).waitFor();
  await button('Archive transfer').click();
  const cursor = () => {
    const key = Object.keys(localStorage).find(key => key.startsWith('gotty:arc-testnet/'));
    return JSON.parse(localStorage.getItem(key)).state.from;
  };
  const before = await page.evaluate(cursor);
  await button('Check status').click();
  await page.waitForFunction(previous => {
    const key = Object.keys(localStorage).find(key => key.startsWith('gotty:arc-testnet/'));
    return JSON.parse(localStorage.getItem(key)).state.from > previous;
  }, before);
  await button('Keep tracking').click();
  await page.evaluate(() => { sessionStorage.minted = 'yes'; });
  await connect(true);
  await button('Review claim').click();
  await button('Authorize with wallet').click();
  await page.getByText(/Checking the original claim/).waitFor();
  await connect(true);
  await dialog.getByText(/Checking the original claim/).waitFor();
  assert.deepEqual(await page.evaluate(() => JSON.parse(sessionStorage.prompts)), ['deposit ETH', 'claim']);
});

// Keep the real browser adapters and storage across reloads. The Node fixtures
// own just the simulated chain, provider API and wallet responses.
async function sepoliaFunding(t, fixture, send) {
  const { page, origin, button } = await dynamicFixture(t);
  const { services, input } = fixture;
  const dialog = page.getByRole('dialog', { name: 'Fund account' });
  page.setDefaultTimeout(15000);
  await page.exposeFunction('testBridgeRpc', (id, request) => services.transport({ id })({}).request(request));
  await page.exposeFunction('testBridgeFetch', async (url, init) => {
    const response = await services.fetch(url, init);
    return { status: response.status, body: await response.text() };
  });
  await page.exposeFunction('testBridgeNote', id => services.getNoteBlock(id));
  await page.exposeFunction('testBridgeSend', tx => {
    const call = { ...tx, chainId: Number(tx.chainId), value: BigInt(tx.value) };
    assert.equal(call.chainId, 11155111);
    assert.equal(call.from, input.sender);
    assert.equal(call.value, 0n);
    return send(call);
  });
  async function connect(reload = false) {
    if (reload) await page.reload();
    else await page.goto(origin + '?external&bridge&sepolia');
    // Non-USDCx claims require an existing balance for Miden fees.
    await page.evaluate(() => { window.signing.balance = 1_000_000n; });
    await button('Connect to Miden').click();
    await button(reload ? 'View deposit' : 'Fund account').click();
  }
  await connect();
  await dialog.getByLabel('Funding route').selectOption(input.route);
  await dialog.getByLabel('Amount (USDC)').fill('1');
  await button('Review deposit').click();
  await button('Approve USDC').waitFor();
  return { dialog, button, reload: () => connect(true) };
}

test('Fund account restores the CCTP fee, original burn and forwarded USDCx note across reloads', async t => {
  const { fixture } = await import('../../bridge/tests/cctp-fixture.ts');
  const { approvalHash, depositHash } = await import('../../bridge/tests/arc-fixture.ts');
  const f = fixture(0);
  const { state } = f;
  const { button, dialog, reload } = await sepoliaFunding(t, f, call => {
    state.calls.push(call);
    return state.calls.length === 1 ? approvalHash : depositHash;
  });
  await dialog.getByText('0.075 USDC', { exact: true }).waitFor();
  await dialog.getByText('1.075 USDC', { exact: true }).waitFor();
  await button('Approve USDC').click();
  await dialog.getByText(/Waiting for the USDC approval/).waitFor();
  state.approved = true;
  state.allowance = 1_075_000n;
  await reload();
  await button('Deposit USDC').click();
  await dialog.getByText(/Waiting for the Circle burn/).waitFor();
  state.deposited = true;
  await reload();
  await dialog.getByText(/Circle is forwarding/).waitFor();
  Object.assign(state, { indexed: true, executed: true, attested: true });
  await reload();
  await button('Review claim').waitFor();
  assert.equal(state.calls.length, 2);
});

test('Fund account preserves the Epoch lock after losing the solver response and separates settlement from credit', async t => {
  const { fixture, amount, word } = await import('../../bridge/tests/epoch-fixture.ts');
  const f = fixture();
  const { state } = f;
  const { button, dialog, reload } = await sepoliaFunding(t, f, call => f.options.send(call));
  await dialog.getByText('0.991855 USDC', { exact: true }).waitFor();
  await button('Approve USDC').click();
  await dialog.getByText(/Check the original Sepolia transaction/).waitFor();
  state.block++;
  state.allowance = amount;
  await reload();
  await button('Deposit USDC').click();
  await dialog.getByText(/Check the original Sepolia transaction/).waitFor();
  state.block++;
  state.lock = amount;
  state.loseAllocation = true;
  await reload();
  await button('Submit to Epoch').click();
  await dialog.getByText(/Awaiting the original Epoch intent/).waitFor();
  await reload();
  await dialog.getByText(/Awaiting the original Epoch intent/).waitFor();
  assert.equal(await button('Submit to Epoch').count(), 0);
  state.lock = 0n;
  state.rows = [{ status: 'completed', chainId: 999999999, transactionHash: word(5) }];
  await reload();
  await dialog.getByText(/Epoch reports settlement/).waitFor();
  await button('Close tracking').waitFor();
  assert.equal(await button('Review claim').count(), 0);
  assert.equal(state.calls.length, 2);
  assert.equal(state.requests.filter(r => r.endpoint === '/compact').length, 1);
});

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
