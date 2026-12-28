import assert from 'node:assert/strict';
import { prepareArcDeposit } from '../../../bridge/src/index.ts';
import { arcFixture, depositHash, sender, recipient } from '../../../bridge/tests/arc-fixture.ts';
import { dynamicFixture } from './fixture.mjs';

export const arcKey = 'gotty:arc-testnet/v1/' + sender.toLowerCase() + '/' + recipient;
export const draft = prepareArcDeposit({ sender, recipient, amount: 1_000_000n });
export const delivered = { ...draft, deposit: { afterBlock: '11', hash: depositHash } };

export async function newArcFixture(t, options) {
  const { page, origin, button } = await dynamicFixture(t, options);
  page.setDefaultTimeout(7500);
  const prompts = () => page.evaluate(() => JSON.parse(sessionStorage.prompts ?? '[]'));
  await page.goto(origin + '?external&bridge');
  await button('Connect to Miden').click();
  await button('Fund account').click();
  await page.getByLabel('Amount (USDC)').fill('1');
  return { page, button, prompts };
}

export async function savedArcFixture(t, { embedded = false, ...options } = {}) {
  const { page, origin, button, challenge, sign } = await dynamicFixture(t, options);
  page.setDefaultTimeout(10_000);
  const key = arcKey;
  await page.goto(origin + (embedded ? '?bridge' : '?external&bridge'));
  const prompts = () => page.evaluate(() => JSON.parse(sessionStorage.prompts ?? '[]'));
  async function claimFromDashboard(expected) {
    await button('Claim').click();
    await button('Authorize with wallet').click();
    await page.getByRole('alert').filter({ hasText: expected }).waitFor();
  }
  const dialog = page.getByRole('dialog', { name: 'Fund account' });
  async function seed(record = JSON.stringify(delivered)) {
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
  return { page, key, button, dialog, prompts, claimFromDashboard, seed, archive, resume, challenge, sign };
}

// Keep the real browser adapters and storage across reloads. The Node fixtures
// own just the simulated chain, provider API and wallet responses.
export async function sepoliaFunding(t, fixture, {
  embedded = false, send = () => assert.fail('Unexpected wallet request'), ...options
} = {}) {
  const { page, origin, button, challenge } = await dynamicFixture(t, options);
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
    else await page.goto(origin + (embedded ? '?bridge&sepolia' : '?external&bridge&sepolia'));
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
  return { page, dialog, button, challenge, reload: () => connect(true) };
}

export async function holdAction(page, button, gesture) {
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
