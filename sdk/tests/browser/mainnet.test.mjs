import assert from 'node:assert/strict';
import { test } from 'node:test';
import { launchConsumer } from './consumer.mjs';

test('the installed package checks Mainnet without a wallet, account lookup or transaction', { timeout: 180_000 }, async t => {
  const { page, origin } = await launchConsumer(t, 'mainnet.js');
  const blocked = [], responses = [];
  await page.route('**/*', route => {
    const request = route.request();
    const url = new URL(request.url());
    const guardian = url.origin === 'https://guardian.cedar.internal.lambdaclass.com' &&
      (url.pathname === '/status' || (url.pathname === '/pubkey' && url.search === '?scheme=ecdsa')) &&
      ['GET', 'OPTIONS'].includes(request.method());
    const rpc = url.origin === 'https://rpc.mainnet.miden.io' &&
      /^\/miden\.node\.v1\.NodeService\/(?:Status|GetLimits|GetBlockHeaderByNumber|SyncChainMmr(?:V2)?|GetProtocolConfig)$/.test(url.pathname);
    if (url.origin === origin || guardian || rpc) return route.continue();
    blocked.push(url.origin + url.pathname);
    return route.abort();
  });
  page.on('response', response => {
    if (response.ok() && response.request().method() !== 'OPTIONS') responses.push(new URL(response.url()).pathname);
  });
  await page.goto(origin);
  const { identity, stores } = await page.evaluate(() => window.checkMainnet()).finally(() => assert.deepEqual(blocked, []));
  assert.deepEqual(identity, {
    network: 'mainnet', genesisCommitment: '0x059cbb0195177b6e39f64f489912ef503cd8d3dffdf1a38b31f3cb504d1ebcef',
    tokenId: '0xe69e6ca6e39df1b10c1e5399399feb', tokenDecimals: 6,
    guardianCommitment: '0xa12b878677dbe26ebdecc9cb1bede899f4694d886ae7e13a1b1c82f1241e886f',
  });
  for (const path of ['/status', '/pubkey', '/Status', '/SyncChainMmr', '/GetBlockHeaderByNumber']) {
    assert.ok(responses.some(url => url.endsWith(path) || url.endsWith(path + 'V2')), path);
  }
  assert.deepEqual(stores, []);
});
