import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { browserFixture } from './browserFixture.mjs';

test('Dynamic demo explains signing prompts and isolates cancellation, retry and interrupted submission', async t => {
  const replacement = fileURLToPath(new URL('./dynamic/host.mjs', import.meta.url));
  const { browser, origin } = await browserFixture(t, 'dynamic/session.jsx', [
    /^@gotty\/miden(?:\/dynamic)?$/, /^@dynamic-labs-sdk\/(?:react-hooks|client(?:\/waas)?)$/,
    /^\.\/wallet-login\.tsx$/,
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
    await challenge.getByText('Authorize this note claim.').waitFor();
    await challenge.getByLabel('Verification code from your authenticator app').waitFor();
    assert.equal(await input.inputValue(), '');
    await input.fill('000000');
    await verify.click();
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
  await page.goto(origin);
  const connect = button('Connect to Miden');
  await connect.waitFor();
  assert.equal(await button('Set up authenticator').count(), 0);
  const connections = () => page.evaluate(() => window.signing.connections);
  let expectedConnections = 0;
  for (const [failure, expected] of [
    ['wallet', /refreshing your dynamic sign-in.*sign in again/i],
    ['network', /refreshing your dynamic sign-in.*network/i],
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
  assert.equal(await metric('Errors · Refreshing your Dynamic sign-in'), '2');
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
    await input.fill('000000');
    await verify.click();
    await challenge.getByText(guidance, { exact: true }).waitFor({ timeout: 3000 });
    assert.equal((await challenge.getByRole('alert').innerText()).trim(), guidance);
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
    await input.fill('000000');
    await verify.click();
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
  assert.equal(await metric('Signing verification prompts'), '2');
  assert.equal(await metric('Wallet signatures'), '1');
  assert.equal(await metric('Authorizations requested'), '2');
  assert.equal(await metric('Transaction proving'), 'Remote prover');
  assert.match(await metric('Last proof stage'), /^\d+\.\d s$/);
  assert.match(await metric('Last submission stage'), /^\d+\.\d s$/);
  assert.equal(await metric('Errors · Submitting to Miden'), '1');
  assert.deepEqual(faults, []);
});
