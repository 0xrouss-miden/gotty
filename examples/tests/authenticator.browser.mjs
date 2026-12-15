import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { browserFixture } from './browserFixture.mjs';

async function setupFixture(t) {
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
  async function assertStopped() {
    const dialog = page.getByRole('dialog');
    assert.equal(await close.isVisible(), true);
    assert.equal(await dialog.getByRole('button').count(), 1, 'Only Close remains after setup stops');
    assert.equal(await dialog.locator('form, input, canvas').count(), 0);
  }
  const counts = () => page.evaluate(() => {
    const { registers, verifies, backups, saved } = window.setup;
    const { connections, signatures, submissions } = window.signing;
    return [registers, verifies, backups, saved, connections, signatures, submissions];
  });
  const untouched = [0, 0, 0, 0, 0, 0, 0];
  t.after(() => assert.deepEqual(faults, []));
  return { page, origin, button, open, create, input, verify, close, qr, counts, untouched, assertStopped };
}

test('credential verification precedes pairing when required and never authorizes a wallet action', async t => {
  const { page, origin, button, open, create, close, qr, counts, untouched, assertStopped } = await setupFixture(t);
  await page.goto(origin);
  await open.waitFor();
  await page.evaluate(() => { window.setup.delayInspection = true; });
  await open.click();
  await page.waitForFunction(() => window.setup.release);
  await close.click();
  const waiting = page.getByRole('status').filter({ hasText: 'Waiting for Dynamic to finish the setup request…' });
  await waiting.waitFor();
  assert.equal(await open.isDisabled(), true);
  assert.equal(await button('Connect to Miden').isDisabled(), true);
  await page.evaluate(() => window.setup.release());
  await waiting.waitFor({ state: 'detached' });
  assert.deepEqual(await counts(), untouched);

  for (const outcome of ['cancel', 'already paired', 'resend']) {
    await page.goto(origin);
    await open.click();
    await page.evaluate(value => { window.setup.emailRequired = true; window.setup.delayEmail = value; }, outcome !== 'resend');
    await create.click();
    const send = button('Send email code');
    await send.waitFor();
    assert.equal(await page.evaluate(() => window.setup.emails), 0);
    assert.deepEqual(await counts(), untouched);
    await send.click();
    const email = page.getByLabel('Code from your email');
    const confirm = button('Verify email and show QR code');
    await email.fill('111111');
    await confirm.click();
    const alert = await page.getByRole('alert').innerText();
    assert.match(alert, /email code/i);
    assert.doesNotMatch(alert, /private fixture/i);
    assert.deepEqual(await counts(), untouched);
    if (outcome === 'resend') {
      await email.fill('111');
      await button('Resend email code').click();
      await page.waitForFunction(() => window.setup.emails === 2 && document.querySelector('dialog input:enabled'));
      await page.getByRole('alert').waitFor({ state: 'detached' });
      assert.equal(await email.inputValue(), '', 'Resending clears the code tied to the prior email');
    }
    await email.fill('000000');
    await confirm.click();
    if (outcome === 'cancel') {
      await page.waitForFunction(() => window.setup.release);
      await close.click();
      await waiting.waitFor();
      await page.evaluate(() => window.setup.release());
      await waiting.waitFor({ state: 'detached' });
      assert.equal(await qr.count(), 0);
      assert.deepEqual(await counts(), untouched);
    } else if (outcome === 'already paired') {
      await page.waitForFunction(() => window.setup.release);
      await page.evaluate(() => { window.setup.paired = true; window.setup.release(); });
      await page.getByText(/already paired/i).waitFor();
      assert.equal(await qr.count(), 0);
      assert.deepEqual(await counts(), untouched);
    } else {
      await qr.waitFor();
      assert.deepEqual(await counts(), [1, 0, 0, 0, 0, 0, 0]);
    }
    assert.equal(await page.evaluate(() => window.setup.emails), outcome === 'resend' ? 2 : 1);
  }
  await page.goto(origin);
  await open.click();
  await page.evaluate(() => Object.assign(window.setup, { emailRequired: true, sendFailure: true }));
  await create.click();
  const send = button('Send email code');
  await send.click();
  const failure = page.getByRole('alert');
  assert.match(await failure.innerText(), /could not send the email code/i);
  assert.doesNotMatch(await failure.innerText(), /private fixture/);
  assert.equal(await send.isEnabled(), true);
  assert.deepEqual(await counts(), untouched);
  await page.evaluate(() => Object.assign(window.setup, { sendFailure: false, delaySend: true, stillRequired: true }));
  await send.click();
  await page.waitForFunction(() => window.setup.release);
  assert.equal(await send.isDisabled(), true);
  await page.evaluate(() => window.setup.release());
  await page.getByLabel('Code from your email').fill('000000');
  await button('Verify email and show QR code').click();
  assert.match(await failure.innerText(), /still requires email verification/i);
  assert.equal(await page.evaluate(() => window.setup.emails), 2);
  await assertStopped();
  assert.deepEqual(await counts(), untouched);

  for (const [flag, guidance, registrations] of [
    ['unconfirmed', /did not offer a supported verification method/i, 0],
    ['registerFailure', /could not issue the pairing QR code/i, 1],
  ]) {
    await page.goto(origin);
    await open.click();
    await page.evaluate(key => { window.setup[key] = true; }, flag);
    await create.click();
    const message = await page.getByRole('alert').innerText();
    assert.match(message, guidance);
    assert.doesNotMatch(message, /private fixture/);
    await assertStopped();
    assert.deepEqual(await counts(), [registrations, 0, 0, 0, 0, 0, 0]);
  }
});

test('the private Dynamic demo pairs only on request, without signing or replacing an existing method', async t => {
  const { page, origin, button, open, create, input, verify, close, qr, counts, untouched, assertStopped } = await setupFixture(t);
  for (const param of ['live', 'disabled', 'device']) {
    await page.goto(origin + '?' + param);
    await button(param === 'device' ? 'Check device verification' : 'Connect to Miden').waitFor();
    assert.equal(await open.count(), 0);
    assert.deepEqual(await counts(), untouched);
  }

  await page.goto(origin);
  await page.setViewportSize({ width: 320, height: 568 });
  await page.addStyleTag({ path: fileURLToPath(new URL('../../demo/src/styles.css', import.meta.url)) });
  await open.click();
  await create.waitFor();
  const email = page.getByRole('dialog').getByText('w'.repeat(48) + '@example.invalid', { exact: true });
  await email.waitFor();
  assert.equal(await email.evaluate(element => {
    const message = element.closest('p');
    const dialog = element.closest('dialog');
    const bounds = dialog.getBoundingClientRect();
    const lines = [...element.getClientRects()];
    return dialog.scrollWidth <= dialog.clientWidth && message.scrollWidth <= message.clientWidth &&
      lines.length > 1 && lines.every(line => line.left >= bounds.left && line.right <= bounds.right);
  }), true, 'The full email wraps inside the pairing dialog');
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

  for (const [flag, guidance] of [['switchUser', /session changed/i], ['deviceRequired', /check your sign-in and device verification/i]]) {
    await page.goto(origin);
    await open.click();
    await create.waitFor();
    await page.evaluate(key => { window.setup[key] = true; }, flag);
    await create.click();
    const message = await page.getByRole('alert').innerText();
    assert.match(message, guidance);
    assert.doesNotMatch(message, /private fixture/);
    await assertStopped();
    assert.deepEqual(await counts(), untouched);
  }

  await page.goto(origin);
  await open.click();
  await create.click();
  await qr.waitFor();
  assert.deepEqual(await counts(), [1, 0, 0, 0, 0, 0, 0]);
  assert.doesNotMatch(await page.content(), /otpauth:|secret=EXAMPLE/);
  const alert = page.getByRole('alert');
  for (const [limited, code, guidance] of [
    [false, '111111', 'Dynamic could not verify the code. Check the current code and try again.'],
    [true, '000000', 'Too many verification attempts. Wait before trying again.'],
  ]) {
    await page.evaluate(value => { window.setup.rateLimited = value; }, limited);
    await input.fill(code);
    await verify.click();
    await alert.filter({ hasText: guidance }).waitFor();
    assert.equal((await alert.innerText()).trim(), guidance);
    assert.doesNotMatch(await page.locator('body').innerText(), /private fixture/);
    assert.equal(await input.inputValue(), '');
  }
  await page.evaluate(() => { window.setup.rateLimited = false; });
  await input.fill('000000');
  await verify.click();
  const showCodes = button('View recovery codes');
  await showCodes.waitFor();
  assert.equal(await qr.count(), 0);
  assert.deepEqual(await counts(), [1, 3, 0, 0, 0, 0, 0]);
  await showCodes.click();
  await page.getByText('synthetic-one').waitFor();
  await close.click();
  assert.doesNotMatch(await page.content(), /synthetic-one/);
  assert.deepEqual(await counts(), [1, 3, 1, 0, 0, 0, 0]);
  await open.click();
  await showCodes.click();
  await button('I saved my recovery codes').click();
  await page.getByText(/authenticator is paired/i).waitFor();
  assert.deepEqual(await counts(), [1, 3, 2, 1, 0, 0, 0]);
  assert.doesNotMatch(await page.content(), /synthetic-one/);
  await close.click();
  await open.click();
  await page.getByText(/already paired/i).waitFor();
  assert.equal(await create.count(), 0);
  assert.deepEqual(await counts(), [1, 3, 2, 1, 0, 0, 0]);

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
    const waiting = page.getByRole('status').filter({ hasText: 'Waiting for Dynamic to finish the setup request…' });
    await waiting.waitFor();
    await page.evaluate(() => {
      window.setup.delayInspection = false;
      window.setup.release();
    });
    await waiting.waitFor({ state: 'detached' });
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
});
