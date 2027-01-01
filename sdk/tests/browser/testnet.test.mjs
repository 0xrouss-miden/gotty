import assert from 'node:assert/strict';
import { test } from 'node:test';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { launchConsumer } from './consumer.mjs';

test('the packaged SDK can sync the live testnet before account lookup', { timeout: 180_000 }, async t => {
  const { page, origin } = await launchConsumer(t, 'package.js');
  const signer = privateKeyToAccount(generatePrivateKey());
  await page.exposeFunction('signForTest', data => {
    assert.equal(data.domain.name, 'Guardian Key Discovery');
    return signer.signTypedData(data);
  });
  const blocked = [];
  await page.route('**/*', route => {
    const request = route.request();
    const url = new URL(request.url());
    const status = url.origin === 'https://guardian-testnet.openzeppelin.com' && ['/status', '/pubkey'].includes(url.pathname) &&
      ['GET', 'OPTIONS'].includes(request.method());
    const sync = url.origin === 'https://rpc.testnet.miden.io' &&
      /^\/miden\.node\.v1\.NodeService\/(?:Get|Sync|Status)[a-zA-Z0-9]*$/.test(url.pathname);
    if (url.origin === origin || status || sync) return route.continue();
    blocked.push(url.origin + url.pathname);
    return route.abort();
  });
  const responses = [];
  page.on('response', response => {
    if (response.ok()) responses.push(new URL(response.url()).pathname);
  });
  await page.goto(origin);
  const stores = await page.evaluate(address => window.checkTestnet(address), signer.address);
  assert.deepEqual(blocked, []);
  assert.ok(responses.includes('/status'));
  assert.ok(responses.some(path => path.includes('/SyncChainMmr')));
  assert.deepEqual(stores, [], 'Canceling before account lookup should release the temporary Miden store.');
});
