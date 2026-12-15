import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { browserFixture } from './browserFixture.mjs';

test('the private Dynamic demo pairs only on request, without signing or replacing an existing method', async t => {
  const replacement = fileURLToPath(new URL('./dynamic/host.mjs', import.meta.url));
  const { browser, origin } = await browserFixture(t, 'dynamic/session.jsx', [
    /^@gotty\/miden(?:\/dynamic)?$/, /^@dynamic-labs-sdk\/(?:react-hooks|client(?:\/waas)?)$/,
    /^\.\/wallet-login\.tsx$/,
  ].map(find => ({ find, replacement })), { 'import.meta.env.VITE_DYNAMIC_AUTHENTICATOR_SETUP': '"true"' });
  const page = await browser.newPage();
  const faults = [];
  page.setDefaultTimeout(4000);
  page.on('pageerror', error => faults.push(error.message));
  page.on('console', message => {
    if (message.type() === 'error' || /otpauth|private fixture|synthetic-one|EXAMPLE/.test(message.text())) faults.push(message.type());
  });
  await page.route('**/*', route => {
    if (new URL(route.request().url()).origin === new URL(origin).origin) return route.continue();
    faults.push('Unexpected external request');
    return route.abort();
  });
  const button = name => page.getByRole('button', { name, exact: true });
  const open = button('Set up authenticator');
  const create = button('Show pairing QR code');
  const input = page.getByLabel('Code from your authenticator app');
  const verify = button('Verify pairing');
  const close = button('Close');
  const qr = page.locator('dialog canvas');
  const counts = () => page.evaluate(() => {
    const { registers, verifies, backups, saved } = window.setup;
    const { connections, signatures, submissions } = window.signing;
    return [registers, verifies, backups, saved, connections, signatures, submissions];
  });
  const untouched = [0, 0, 0, 0, 0, 0, 0];
  for (const param of ['live', 'disabled', 'device']) {
    await page.goto(origin + '?' + param);
    await button(param === 'device' ? 'Check device verification' : 'Connect to Miden').waitFor();
    assert.equal(await open.count(), 0);
    assert.deepEqual(await counts(), untouched);
  }

  await page.goto(origin);
  await page.setViewportSize({ width: 320, height: 568 });
  await open.click();
  await create.waitFor();
  await page.getByRole('dialog').getByText('wallet@example.invalid', { exact: true }).waitFor();
  assert.deepEqual(await counts(), untouched);
  await close.click();
  await page.evaluate(() => { window.setup.other = true; });
  await open.click();
  await page.getByText(/another verification method/i).waitFor();
  assert.equal(await create.count(), 0);
  await close.click();
  await page.evaluate(() => { window.setup.other = false; window.setup.unavailable = true; });
  await open.click();
  await page.getByRole('alert').waitFor();
  assert.equal(await create.count(), 0);
  assert.doesNotMatch(await page.locator('body').innerText(), /private fixture/);
  assert.deepEqual(await counts(), untouched);
  await close.click();
  await page.evaluate(() => { window.setup.unavailable = false; });
  await open.click();
  await create.waitFor();
  await page.evaluate(() => { window.setup.paired = true; });
  await create.click();
  await page.getByText(/already paired/i).waitFor();
  assert.deepEqual(await counts(), untouched);
  await close.click();

  await page.goto(origin);
  await open.click();
  await create.waitFor();
  await page.evaluate(() => { window.setup.switchUser = true; });
  await create.click();
  await page.getByRole('alert').waitFor();
  assert.equal(await qr.count(), 0);
  assert.deepEqual(await counts(), untouched);

  await page.goto(origin);
  await open.click();
  await create.click();
  await qr.waitFor();
  assert.deepEqual(await counts(), [1, 0, 0, 0, 0, 0, 0]);
  assert.doesNotMatch(await page.content(), /otpauth:|secret=EXAMPLE/);
  await input.fill('111111');
  await verify.click();
  await page.getByRole('alert').waitFor();
  assert.doesNotMatch(await page.locator('body').innerText(), /private fixture/);
  assert.equal(await input.inputValue(), '');
  await input.fill('000000');
  await verify.click();
  const showCodes = button('View recovery codes');
  await showCodes.waitFor();
  assert.equal(await qr.count(), 0);
  assert.deepEqual(await counts(), [1, 2, 0, 0, 0, 0, 0]);
  await showCodes.click();
  await page.getByText('synthetic-one').waitFor();
  await close.click();
  assert.doesNotMatch(await page.content(), /synthetic-one/);
  assert.deepEqual(await counts(), [1, 2, 1, 0, 0, 0, 0]);
  await open.click();
  await showCodes.click();
  await button('I saved my recovery codes').click();
  await page.getByText(/authenticator is paired/i).waitFor();
  assert.deepEqual(await counts(), [1, 2, 2, 1, 0, 0, 0]);
  assert.doesNotMatch(await page.content(), /synthetic-one/);
  await close.click();
  await open.click();
  await page.getByText(/already paired/i).waitFor();
  assert.equal(await create.count(), 0);
  assert.deepEqual(await counts(), [1, 2, 2, 1, 0, 0, 0]);

  for (const [delay, registrations] of [['delayInspection', 0], ['delayRegistration', 1]]) {
    await page.goto(origin);
    await open.click();
    await create.waitFor();
    await page.evaluate(key => { window.setup[key] = true; }, delay);
    await create.click();
    await page.waitForFunction(() => window.setup.release);
    await close.click();
    assert.equal(await open.isDisabled(), true);
    assert.equal(await button('Connect to Miden').isDisabled(), true);
    await page.evaluate(async () => {
      window.setup.delayInspection = false;
      window.setup.release();
      await new Promise(requestAnimationFrame);
    });
    assert.equal(await qr.count(), 0);
    assert.equal(await button('Connect to Miden').isEnabled(), true);
    assert.deepEqual(await counts(), [registrations, 0, 0, 0, 0, 0, 0]);
    await open.click();
    await create.waitFor();
    assert.deepEqual(await counts(), [registrations, 0, 0, 0, 0, 0, 0]);
    await close.click();
  }

  await page.goto(origin);
  await open.click();
  await create.click();
  await page.evaluate(() => { window.setup.lostResponse = true; });
  await input.fill('000000');
  await verify.click();
  await showCodes.waitFor();
  assert.deepEqual(await counts(), [1, 1, 0, 0, 0, 0, 0]);
  assert.equal(await qr.count(), 0);
  assert.deepEqual(faults, []);
});
