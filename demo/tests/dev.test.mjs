import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { resolveConfig } from 'vite';

const root = fileURLToPath(new URL('../', import.meta.url));
const source = path => fileURLToPath(new URL(`../../sdk/src/${path}`, import.meta.url));

test('the demo loads the SDK and its browser store from source before the first build', async () => {
  const config = await resolveConfig({ root }, 'serve');
  const resolve = config.createResolver();
  assert.equal(await resolve('@gotty/miden'), source('index.ts'));
  assert.equal(await resolve('#session-store', source('miden/wallet.ts')), source('miden/account/store-browser.ts'));
  assert.equal(await resolve('./local-prover.worker.js', source('miden/proving/local-prover.ts')),
    source('miden/proving/local-prover.worker.ts'));
});

test('TypeScript and Vite resolve exactly the exported bridge entry points from source', async () => {
  const project = fileURLToPath(new URL('../../', import.meta.url));
  const manifest = JSON.parse(readFileSync(project + 'bridge/package.json', 'utf8'));
  const { config } = ts.readConfigFile(project + 'tsconfig.json', ts.sys.readFile);
  const { options } = ts.parseJsonConfigFileContent(config, ts.sys, project);
  const importer = root + 'src/funding/fund-account.tsx';
  const typeSource = name => ts.resolveModuleName(name, importer, options, ts.sys).resolvedModule?.resolvedFileName;
  const serve = (await resolveConfig({ root }, 'serve')).createResolver();
  const names = [];
  for (const [path, target] of Object.entries(manifest.exports)) {
    const name = manifest.name + path.slice(1);
    const file = project + 'bridge/' + target.replace('./dist/', 'src/').replace(/\.js$/, '.ts');
    names.push(name);
    assert.equal(typeSource(name), file);
    assert.equal(await serve(name, importer), file);
  }
  assert.equal(typeSource('@gotty/bridge/arc'), undefined);
  await assert.rejects(serve('@gotty/bridge/arc', importer), /\.\/arc/);
  assert.deepEqual(Object.keys(options.paths).filter(name => name.startsWith(manifest.name)).sort(), names.sort());
});
