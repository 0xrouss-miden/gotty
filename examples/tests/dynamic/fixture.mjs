import assert from 'node:assert/strict';
import { before } from 'node:test';
import { dynamicSessionFixture } from '../browserFixture.mjs';

// Build the same host once per test file. Each scenario still starts with
// fresh storage, permissions, service workers and wallet state.
let host;
before(async suite => { host = await dynamicSessionFixture(suite); });

export async function dynamicContext(t, { phone } = {}) {
  const context = await host.browser.newContext(phone ? {
    viewport: phone, hasTouch: true,
    // Playwright's Firefox runner supports touch without mobile viewport emulation.
    isMobile: host.browser.browserType().name() !== 'firefox',
  } : {});
  t.after(() => context.close());
  return { context, origin: host.origin };
}

export async function dynamicFixture(t, { phone, mockClock = false } = {}) {
  const { context, origin } = await dynamicContext(t, { phone });
  const page = await context.newPage();
  // Installing the clock can briefly expose time zero. Do it before the app
  // starts so a concurrent status read cannot expire a valid quote.
  if (mockClock) await page.clock.install();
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
