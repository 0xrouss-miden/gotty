import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { approvalHash, depositHash } from '../../bridge/tests/arc-fixture.ts';
import { fixture as circleFixture } from '../../bridge/tests/cctp-fixture.ts';
import { amount, fixture as epochFixture, word } from '../../bridge/tests/epoch-fixture.ts';
import { dynamicFixture } from './dynamic/fixture.mjs';
import { arcKey } from './dynamic/funding-fixture.mjs';

const ethRoute = 'agglayer:sepolia:eth:miden-testnet:v1';

async function depositEth(page, button) {
  await page.getByLabel('Amount (ETH)').fill('1');
  await button('Review deposit').click();
  await button('Deposit ETH').click();
  await page.getByLabel('Original Sepolia transaction hash').waitFor();
}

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
  await routes.selectOption(ethRoute);
  await dialog.getByLabel('Amount (ETH)').fill('1.000000001');
  await button('Review deposit').click();
  await dialog.getByText(/at most 8 decimal/).waitFor();
  await depositEth(page, button);
  await connect(true);
  await dialog.getByLabel('Original Sepolia transaction hash').fill(depositHash);
  await button('Recover from hash').click();
  await dialog.getByText(/Waiting for the exact Agglayer/).waitFor();
  await button('Archive transfer').click();
  const before = await page.evaluate(key => JSON.parse(localStorage.getItem(key)).state.from, arcKey);
  await button('Check status').click();
  await page.waitForFunction(({ key, before }) => JSON.parse(localStorage.getItem(key)).state.from > before, { key: arcKey, before });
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

test('a scan in another tab preserves archive confirmation only for the same Agglayer exit', async t => {
  const { page, origin, button } = await dynamicFixture(t);
  page.setDefaultTimeout(10000);
  await page.goto(origin + '?external&bridge&eth');
  await button('Connect to Miden').click();
  await button('Fund account').click();
  await page.getByLabel('Funding route').selectOption(ethRoute);
  await depositEth(page, button);
  await page.getByLabel('Original Sepolia transaction hash').fill(depositHash);
  await button('Recover from hash').click();
  await page.getByText(/Waiting for the exact Agglayer/).waitFor();
  const other = await page.context().newPage();
  await other.goto(origin + '?external&bridge&eth');
  const saved = () => page.evaluate(key => JSON.parse(localStorage.getItem(key)), arcKey);
  const replace = record => other.evaluate(({ key, record }) => localStorage.setItem(key, JSON.stringify(record)),
    { key: arcKey, record });

  await button('Archive transfer').click();
  const original = await saved();
  await replace({ ...original, state: { ...original.state, hash: approvalHash } });
  await page.getByLabel('Original Sepolia transaction hash').waitFor();
  assert.equal(await button('Confirm archive').count(), 0);
  await replace(original);
  await page.getByText(/Waiting for the exact Agglayer/).waitFor();
  await button('Archive transfer').click();

  const next = await saved();
  next.state.from++;
  next.state.hash = next.state.hash.toUpperCase();
  await replace(next);
  // The original tab has read the newer cursor once it advances the scan again.
  await page.waitForFunction(({ key, from }) => JSON.parse(localStorage.getItem(key)).state.from > from,
    { key: arcKey, from: next.state.from });
  await page.getByText(/Waiting for the exact Agglayer/).waitFor();
  assert.equal(await button('Keep tracking').count(), 1);
  const latest = await saved();
  await button('Confirm archive').click();
  await button('Review deposit').waitFor();
  const archived = await page.evaluate(key => {
    const id = Object.keys(localStorage).find(id => id.startsWith(key + '/archive/'));
    return JSON.parse(JSON.parse(localStorage.getItem(id)).saved);
  }, arcKey);
  assert.deepEqual(archived, latest);
  assert.deepEqual(await page.evaluate(() => JSON.parse(sessionStorage.prompts)), ['deposit ETH']);
});

test('a saved deposit never borrows a route name while its status is loading', async t => {
  const { page, origin, button } = await dynamicFixture(t);
  const sepolia = await circleFixture(0).quote();
  const base = await circleFixture(1).quote();
  const key = 'gotty:arc-testnet/v1/' + sepolia.sender + '/' + sepolia.recipient;
  const summary = page.getByRole('status').filter({ has: button('View deposit') });
  const pauseChecks = () => page.evaluate(() => {
    window.testBridgeRpc = window.testBridgeFetch = () => {
      window.signing.checkingDeposit = true;
      return new Promise(() => {});
    };
  });
  async function checkSummary() {
    await page.waitForFunction(() => window.signing.checkingDeposit);
    assert.match(await summary.innerText(), /^Saved deposit/);
    assert.equal(await page.evaluate(() => sessionStorage.getItem('prompts')), null);
  }

  await page.goto(origin + '?external&bridge&sepolia');
  await page.evaluate(({ key, sepolia }) => localStorage.setItem(key, JSON.stringify(sepolia)), { key, sepolia });
  await pauseChecks();
  await button('Connect to Miden').click();
  await checkSummary();

  // Once Sepolia is visible, replace it from another tab during a slow read.
  await page.reload();
  await button('Connect to Miden').click();
  await summary.filter({ hasText: 'Sepolia deposit' }).waitFor();
  await pauseChecks();
  const other = await page.context().newPage();
  await other.goto(origin + '?external&bridge&sepolia');
  await other.evaluate(({ key, base }) => localStorage.setItem(key, JSON.stringify(base)), { key, base });
  await checkSummary();
});

test('archived Sepolia USDC transfers show their provider even with the same amount and timestamp', async t => {
  const { page, origin, button } = await dynamicFixture(t);
  const circle = await circleFixture(0).quote();
  const epoch = await epochFixture().begin();
  const attempts = [circle, epoch].map(record => ({ ...record, state: { ...record.state, deposit: { afterBlock: '10' } } }));
  attempts.push({ ...epoch, route: 'agglayer:sepolia:usdc:miden-testnet:v1', output: '100000000',
    state: { action: 'deposit', after: '10', from: 20 } });
  await page.setViewportSize({ width: 360, height: 800 });
  await page.goto(origin + '?external&bridge&sepolia');
  await page.addStyleTag({ path: fileURLToPath(new URL('../../demo/src/styles.css', import.meta.url)) });
  await page.evaluate(records => {
    const time = Date.now();
    records.forEach((record, i) => {
      const key = 'gotty:arc-testnet/v1/' + record.sender + '/' + record.recipient;
      localStorage.setItem(key + '/archive/' + time + '/' + i, JSON.stringify({ time, saved: JSON.stringify(record) }));
    });
  }, attempts);
  await button('Connect to Miden').click();
  await button('Fund account').click();
  const dialog = page.getByRole('dialog', { name: 'Fund account' });
  const resume = dialog.getByRole('button', { name: /^Resume .*USDC/ });
  await resume.nth(2).waitFor();
  const labels = await resume.allTextContents();
  for (const provider of ['Circle CCTP', 'Epoch', 'Agglayer']) {
    assert.equal(labels.filter(label => label.includes(provider)).length, 1, provider);
  }
  assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth));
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
  return { page, dialog, button, reload: () => connect(true) };
}

for (const provider of ['Circle', 'Epoch']) {
  test(provider + ' rechecks an expired quote when reopening the deposit without a wallet request', async t => {
    const f = provider === 'Circle' ? circleFixture(0) : epochFixture();
    const { button, dialog } = await sepoliaFunding(t, f, () => assert.fail('Unexpected wallet request'));
    await button('Close').click();
    await dialog.waitFor({ state: 'detached' });
    if (provider === 'Circle') f.state.secondsRemaining = 0;
    else f.state.timestamp += 61;
    await button('View deposit').click();
    await button('New quote').waitFor();
    assert.equal(await button('Approve USDC').count(), 0);
    assert.equal(f.state.calls.length, 0);
  });

  test(provider + ' expiry during the final wallet access check stops the prompt and restores the draft', async t => {
    const f = provider === 'Circle' ? circleFixture(0) : epochFixture();
    const { page, button, dialog } = await sepoliaFunding(t, f, call => {
      f.state.calls.push(call);
      return approvalHash;
    });
    const { key, draft } = await page.evaluate(() => {
      const key = Object.keys(localStorage).find(id => id.startsWith('gotty:arc-testnet/'));
      const draft = localStorage.getItem(key);
      window.signing.onChainRead = () => {
        if (localStorage.getItem(key) === draft) return;
        delete window.signing.onChainRead;
        // Simulate a slow eth_chainId reply after the attempt was saved.
        const time = Date.now(), elapsed = performance.now();
        Date.now = () => time + 121_000;
        performance.now = () => elapsed + 121_000;
      };
      return { key, draft };
    });
    await button('Approve USDC').click();
    if (provider === 'Epoch') await dialog.getByText('Request a fresh Epoch quote before depositing.').waitFor();
    await dialog.getByRole('alert').filter({ hasText: /quote expire/ }).waitFor();
    assert.equal(f.state.calls.length, 0);
    assert.equal(await page.evaluate(key => localStorage.getItem(key), key), draft);
  });
}

test('an open Epoch deposit review expires without sending or losing the confirmed approval', async t => {
  const f = epochFixture();
  const { page, button, dialog, reload } = await sepoliaFunding(t, f, call => f.options.send(call));
  await page.clock.install();
  await button('Approve USDC').click();
  await dialog.getByText(/Check the original Sepolia transaction/).waitFor();
  f.state.block++;
  f.state.allowance = amount;
  await reload();
  await button('Deposit USDC').waitFor();
  const approval = dialog.getByRole('link', { name: 'View approval' });
  const link = await approval.getAttribute('href');
  f.state.timestamp += 61;
  await page.clock.fastForward(6_100);
  await button('New quote').waitFor();
  assert.equal(await button('Deposit USDC').count(), 0);
  assert.equal(await approval.getAttribute('href'), link);
  assert.equal(f.state.calls.length, 1);
});

test('Fund account restores the CCTP fee, original burn and forwarded USDCx note across reloads', async t => {
  const f = circleFixture(0);
  const { state } = f;
  const { button, dialog, reload } = await sepoliaFunding(t, f, call => {
    state.calls.push(call);
    return state.calls.length === 1 ? approvalHash : depositHash;
  });
  async function checkCosts() {
    await dialog.getByText('0.075 USDC', { exact: true }).waitFor();
    await dialog.getByText('1.075 USDC', { exact: true }).waitFor();
  }
  await checkCosts();
  await button('Approve USDC').click();
  await dialog.getByText(/Waiting for the USDC approval/).waitFor();
  await checkCosts();
  state.approved = true;
  state.allowance = 1_075_000n;
  await reload();
  await button('Deposit USDC').click();
  await dialog.getByText(/Waiting for the Circle burn/).waitFor();
  await checkCosts();
  state.deposited = true;
  await reload();
  await dialog.getByText(/Circle is forwarding/).waitFor();
  await checkCosts();
  state.offline = true;
  await reload();
  await dialog.getByText(/Could not verify the saved transfer/).waitFor();
  await checkCosts();
  Object.assign(state, { offline: false, indexed: true, executed: true, attested: true });
  await reload();
  await button('Review claim').waitFor();
  await checkCosts();
  assert.equal(state.calls.length, 2);
});

async function epochDeposit(t) {
  const f = epochFixture();
  const { state } = f;
  const { page, button, dialog, reload } = await sepoliaFunding(t, f, call => f.options.send(call));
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
  return { page, button, dialog, reload, state };
}

async function holdAction(page, button, gesture) {
  if (gesture === 'keyboard') {
    await button.focus();
    await page.keyboard.down('Space');
    return () => page.keyboard.up('Space');
  }
  if (gesture === 'mouse') {
    await button.hover({ position: { x: 10, y: 10 } });
    await page.mouse.down();
    return () => page.mouse.up();
  }
  // Playwright's tap cannot pause between touchstart and touchend.
  const touch = await page.context().newCDPSession(page);
  await touch.send('Emulation.setTouchEmulationEnabled', { enabled: true });
  await button.scrollIntoViewIfNeeded();
  const { x, y } = await button.boundingBox();
  await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: x + 10, y: y + 10 }] });
  return async () => {
    await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await touch.detach();
  };
}

for (const gesture of ['mouse', 'keyboard', 'touch']) {
  test('a ' + gesture + ' press on Submit to Epoch cannot start the withdrawal delay after expiry', async t => {
    const { page, button, dialog, reload, state } = await epochDeposit(t);
    await page.clock.install();
    await reload();
    const submit = button('Submit to Epoch');
    const recover = button('Start withdrawal delay');
    await submit.waitFor();
    const release = await holdAction(page, submit, gesture);
    state.timestamp += 1_300;
    await page.clock.fastForward(6_100);
    await recover.waitFor();
    await release();
    // Allow the browser to dispatch any click generated on release.
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
    assert.equal(await recover.isEnabled(), true);
    assert.equal(state.calls.length, 2);

    const confirm = await holdAction(page, recover, gesture);
    await confirm();
    await dialog.getByText(/Check the original Sepolia transaction/).waitFor();
    assert.equal(state.calls.length, 3);
    assert.equal(state.requests.filter(r => r.endpoint === '/compact').length, 0);
  });
}

test('archiving an Epoch deposit preserves the lock and withdrawal steps without a wallet request', async t => {
  const { page, button, dialog, reload, state } = await epochDeposit(t);
  const key = await page.evaluate(() => Object.keys(localStorage).find(id => id.startsWith('gotty:arc-testnet/')));
  const saved = () => page.evaluate(key => localStorage.getItem(key), key);
  async function archiveAndResume(action) {
    await button(action).waitFor();
    const before = await saved();
    const prompts = state.calls.length;
    const { deposit, recover } = JSON.parse(before).state;
    assert.equal(deposit.hash, word(2));
    if (prompts === 3) assert.equal(recover.hash, word(3));
    await button('Archive transfer').click();
    await button('Confirm archive').click();
    const resume = dialog.getByRole('button', { name: /^Resume .*Epoch/ });
    await resume.waitFor();
    assert.equal(await saved(), null);
    await resume.click();
    await button(action).waitFor();
    assert.equal(await saved(), before);
    assert.equal(state.calls.length, prompts);
  }

  await reload();
  await archiveAndResume('Submit to Epoch');
  state.timestamp += 1_300;
  await reload();
  await archiveAndResume('Start withdrawal delay');
  await button('Start withdrawal delay').click();
  await dialog.getByText(/Check the original Sepolia transaction/).waitFor();
  state.block++;
  // The pending request disappears and then confirms on Sepolia.
  const delayed = state.txs.pop();
  await reload();
  await archiveAndResume('I confirmed cancellation');
  state.txs.push(delayed);
  state.timestamp += 3_900;
  state.withdrawal = 2;
  await reload();
  await archiveAndResume('Withdraw to wallet');
  assert.equal(state.calls.length, 3);
  assert.equal(state.requests.filter(r => r.endpoint === '/compact').length, 0);
});

test('Fund account keeps the Epoch recovery and refund hashes through an offline reload', async t => {
  const { button, dialog, reload, state } = await epochDeposit(t);
  state.timestamp += 1_300;
  await reload();
  await button('Start withdrawal delay').click();
  await dialog.getByText(/Check the original Sepolia transaction/).waitFor();
  state.block++;
  state.timestamp += 3_900;
  state.withdrawal = 2;
  await reload();
  await button('Withdraw to wallet').click();
  await dialog.getByText(/Check the original Sepolia transaction/).waitFor();
  state.chain = 0;
  await reload();
  await dialog.getByText(/Could not verify the saved transfer/).waitFor();
  await dialog.getByText(word(3), { exact: true }).waitFor();
  await dialog.getByText(word(4), { exact: true }).waitFor();
  assert.equal(await button('Withdraw to wallet').count(), 0);
  assert.equal(state.calls.length, 4);
});

test('Fund account preserves the Epoch lock after losing the solver response and separates settlement from credit', async t => {
  const { button, dialog, reload, state } = await epochDeposit(t);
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
