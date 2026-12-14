import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { browserFixture } from './browserFixture.mjs';

test('Dynamic demo separates late verification from a new claim and reports an interrupted submission', async t => {
  const replacement = fileURLToPath(new URL('./dynamic/host.mjs', import.meta.url));
  const { browser, origin } = await browserFixture(t, 'dynamic/session.jsx', [
    /^@gotty\/miden(?:\/dynamic)?$/, /^@dynamic-labs-sdk\/(?:react-hooks|client)$/,
    /^\.\.\/dynamic\.ts$/, /^\.\/wallet-login\.tsx$/,
  ].map(find => ({ find, replacement })));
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
  async function start() {
    await button('Claim').click();
    await button('Authorize with wallet').click();
    assert.equal(await input.inputValue(), '');
    await input.fill('000000');
    await verify.click();
  }
  const counts = () => page.evaluate(() => [window.signing.signatures, window.signing.submissions]);
  await page.goto(origin);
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
  await verify.click();
  await page.waitForFunction(() => window.signing.finishProof);
  await button('Generating the transaction proof…').waitFor();
  await page.evaluate(() => window.signing.finishProof());
  await page.waitForFunction(() => window.signing.finishSubmission);
  await button('Submitting to Miden…').waitFor();
  await page.evaluate(() => window.signing.finishSubmission());
  await page.getByText(/saved approval window closed at block 130/i).waitFor();
  assert.equal(await button('Claim').isDisabled(), true);
  assert.deepEqual(await counts(), [1, 1]);

  await page.getByText('Pilot diagnostics').click();
  const diagnostics = page.locator('details.diagnostics');
  const metric = label => diagnostics.getByText(label, { exact: true }).locator('..').locator('dd').innerText();
  assert.equal(await metric('Signing verification prompts'), '2');
  assert.equal(await metric('Wallet signatures'), '1');
  assert.equal(await metric('Authorizations requested'), '2');
  assert.equal(await metric('Transaction proving'), 'Remote prover');
  assert.match(await metric('Last proof stage'), /^\d+\.\d s$/);
  assert.match(await metric('Last submission stage'), /^\d+\.\d s$/);
  assert.equal(await metric('Errors · Submitting to Miden'), '1');
  assert.deepEqual(faults, []);
});
