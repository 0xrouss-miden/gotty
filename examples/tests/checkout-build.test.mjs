import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

test('the production merchant entries leave Miden JS and the optional signer out of startup', async t => {
  const { output } = await build({
    root: fileURLToPath(new URL('../', import.meta.url)),
    configFile: fileURLToPath(new URL('../vite.checkout.config.ts', import.meta.url)),
    build: { write: false },
  });
  const chunks = new Map(output.filter(item => item.type === 'chunk').map(chunk => [chunk.fileName, chunk]));
  const entries = [...chunks.values()].filter(chunk => chunk.isEntry);
  assert.equal(entries.length, 2);
  for (const entry of entries) {
    const eager = new Set([entry]);
    let bytes = 0;
    for (const chunk of eager) {
      for (const name of chunk.imports) eager.add(chunks.get(name));
      bytes += Buffer.byteLength(chunk.code);
      for (const id of chunk.moduleIds) {
        assert.doesNotMatch(id, /\/@miden-sdk\/(miden-sdk|react)\/|\/MidenFiSignerProvider\.js$/);
      }
    }
    const react = entry.facadeModuleId.endsWith('/adapter-checkout/index.html');
    t.diagnostic(`${react ? 'React' : 'Classic'} checkout with static dependencies · ${bytes} bytes`);
    assert.ok(bytes <= (react ? 290_000 : 52_000), 'Initial merchant JS grew by more than 10%');
  }
});
