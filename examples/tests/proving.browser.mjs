import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { browserFixture } from './browserFixture.mjs';

test('a wallet session keeps its selected prover through private disclosure and can choose again after expiry', async t => {
  const sdk = fileURLToPath(new URL('./operationSelection.sdk.mjs', import.meta.url));
  const { browser, origin } = await browserFixture(t, 'proving.fixture.jsx', [{ find: /^@gotty\/miden$/, replacement: sdk }]);
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  await page.route('**/*', route => new URL(route.request().url()).origin === new URL(origin).origin ? route.continue() : route.abort());
  await page.goto(origin);
  const mode = page.getByRole('combobox', { name: 'Transaction proving' });
  assert.equal(await mode.inputValue(), 'remote');
  for (const proving of ['remote', 'local']) {
    const remote = proving === 'remote';
    if (!remote) await mode.selectOption('local');
    await page.getByRole('button', { name: remote ? 'Connect to Miden' : 'Reconnect to Miden' }).click();
    await page.getByRole('button', { name: 'Review claim', exact: true }).click();
    assert.equal(await page.getByRole('combobox', { name: 'Transaction proving', disabled: false }).count(), 0);
    const consent = page.getByRole('region', { name: 'Prepare a private claim' });
    await consent.getByText('https://guardian.example', { exact: true }).waitFor();
    await consent.getByText('https://rpc.example', { exact: true }).waitFor();
    await consent.getByText(/validator set can decrypt/i).waitFor();
    if (remote) {
      await consent.getByText('https://prover.example', { exact: true }).waitFor();
      await consent.getByText(/receives the transaction witness/).waitFor();
      await page.evaluate(() => window.provingHost.expire());
      await mode.waitFor();
      assert.equal(await consent.count(), 0);
    } else {
      assert.match(await consent.innerText(), /browser computes the proof.*witness on this device/);
      assert.equal(await consent.getByText('https://prover.example', { exact: true }).count(), 0);
      await consent.getByRole('button', { name: 'Cancel claim' }).click();
      await page.evaluate(() => window.provingHost.suspend());
      await page.getByRole('alert').getByText('The browser suspended this page.', { exact: true }).waitFor();
      await page.getByRole('button', { name: 'Reconnect to Miden' }).waitFor();
    }
  }
  const { connections, logouts } = await page.evaluate(() => ({ connections: window.provingHost.connections, logouts: window.provingHost.logouts }));
  assert.deepEqual(connections.map(c => c.proving), ['remote', 'local']);
  assert.equal(connections[1].address, connections[0].address);
  assert.equal(connections[1].accountId, '0x' + '2'.repeat(30));
  assert.equal(logouts, 0);
});
