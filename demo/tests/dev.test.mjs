import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { resolveConfig } from 'vite';

const root = fileURLToPath(new URL('../', import.meta.url));
const source = path => fileURLToPath(new URL(`../../sdk/src/${path}`, import.meta.url));

test('the demo loads the SDK and its browser store from source before the first build', async () => {
  const config = await resolveConfig({ root }, 'serve');
  const resolve = config.createResolver();
  assert.equal(await resolve('@gotty/miden'), source('index.ts'));
  assert.equal(await resolve('@gotty/bridge'), fileURLToPath(new URL('../../bridge/src/index.ts', import.meta.url)));
  for (const name of ['agglayer', 'cctp', 'epoch', 'near', 'near/server']) {
    const path = name === 'near/server' ? name : name + '/provider';
    assert.equal(await resolve('@gotty/bridge/' + name),
      fileURLToPath(new URL('../../bridge/src/providers/' + path + '.ts', import.meta.url)));
  }
  assert.equal(await resolve('#session-store', source('miden/wallet.ts')), source('miden/account/store-browser.ts'));
  assert.equal(await resolve('./local-prover.worker.js', source('miden/proving/local-prover.ts')),
    source('miden/proving/local-prover.worker.ts'));
});
