import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { keccak256 } from 'viem';
import { dynamicSessionFixture } from './browserFixture.mjs';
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

async function savedArcFixture(t) {
  const { page, origin, button } = await dynamicFixture(t);
  page.setDefaultTimeout(10_000);
  const { sender, recipient } = await import('../../bridge/tests/arc-fixture.ts');
  const key = 'gotty:arc-testnet/v1/' + sender.toLowerCase() + '/' + recipient;
  await page.goto(origin + '?external&bridge');
  const prompts = () => page.evaluate(() => JSON.parse(sessionStorage.prompts ?? '[]'));
  async function claimFromDashboard(expected) {
    await button('Claim').click();
    await button('Authorize with wallet').click();
    await page.getByRole('alert').filter({ hasText: expected }).waitFor();
  }
  return { page, key, button, prompts, claimFromDashboard, sender, recipient };
}

test('the dashboard honors a lost claim across archive, reload and a different active transfer', async t => {
  const { page, key, button, prompts, claimFromDashboard, sender, recipient } = await savedArcFixture(t);
  const { prepareArcDeposit } = await import('../../bridge/src/index.ts');
  const { arcFixture, depositHash } = await import('../../bridge/tests/arc-fixture.ts');
  const draft = prepareArcDeposit({ sender, recipient, amount: 1_000_000n });
  const record = { ...draft, deposit: { afterBlock: '11', hash: depositHash } };
  await page.evaluate(({ key, record, input }) => {
    localStorage.setItem(key, JSON.stringify(record));
    sessionStorage.deposited = 'yes';
    sessionStorage.depositData = input;
  }, { key, record, input: arcFixture().state.input });
  await button('Connect to Miden').click();
  await button('View deposit').click();
  await button('Review claim').click();
  await button('Authorize with wallet').click();
  await page.getByText(/Checking the original claim/).waitFor();
  await claimFromDashboard(/already has a saved attempt/);
  assert.deepEqual(await prompts(), ['claim']);

  await button('View deposit').click();
  await button('Archive transfer').click();
  await button('Confirm archive').click();
  await button('Review deposit').waitFor();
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
  const { page, key, button, prompts, claimFromDashboard } = await savedArcFixture(t);
  const unknown = JSON.stringify({ route: 'unknown-v2', amount: '2000000' });
  const damaged = '{incomplete';
  await page.evaluate(({ key, unknown }) => {
    localStorage.setItem(key, unknown);
    localStorage.setItem(key + '/delivery', 'original delivery');
  }, { key, unknown });
  await button('Connect to Miden').click();
  await button('View deposit').click();
  const dialog = page.getByRole('dialog', { name: 'Fund account' });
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
