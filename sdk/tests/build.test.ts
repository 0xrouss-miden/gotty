import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

test('the SDK build retires only known obsolete modules and preserves unknown output pairs for verification', t => {
  const dir = mkdtempSync(join(tmpdir(), 'gotty-build-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sdk = fileURLToPath(new URL('../', import.meta.url));
  const src = join(dir, 'src', 'miden'), dist = join(dir, 'dist', 'miden');
  mkdirSync(join(dir, 'scripts'));
  mkdirSync(src, { recursive: true });
  mkdirSync(dist, { recursive: true });
  copyFileSync(join(sdk, 'scripts', 'prune-dist.mjs'), join(dir, 'scripts', 'prune-dist.mjs'));
  copyFileSync(join(sdk, 'package.json'), join(dir, 'package.json'));
  writeFileSync(join(dir, 'tsconfig.json'), JSON.stringify({
    compilerOptions: { rootDir: 'src', outDir: 'dist', declaration: true, skipLibCheck: true, jsx: 'react-jsx', types: [] },
    include: ['src'],
  }));
  writeFileSync(join(src, 'payment.ts'), 'export const current = true;');
  writeFileSync(join(src, 'accounts.tsx'), 'export const active = true;');
  const stray = ['unknown.d.ts', 'unknown.js', 'swap.js', 'assets.d.ts', 'unexpected.txt'];
  for (const name of [...stray, 'candidate-request.js', 'candidate-request.d.ts']) writeFileSync(join(dist, name), '');

  for (const name of ['wallet-output', 'accounts', 'extra']) {
    for (const ext of ['.js', '.d.ts']) writeFileSync(join(dir, 'dist', name + ext), '');
  }

  const dapp = join(dir, 'dist', 'dapp');
  mkdirSync(dapp);
  mkdirSync(join(dir, 'src', 'dapp'));
  for (const ext of ['.js', '.d.ts']) writeFileSync(join(dapp, 'account-encoding' + ext), '');
  const evm = join(dir, 'dist', 'evm');
  mkdirSync(evm);
  mkdirSync(join(dir, 'src', 'evm'));
  writeFileSync(join(dir, 'src', 'evm', 'prompt.ts'), 'export const current = true;');
  for (const ext of ['.js', '.d.ts']) writeFileSync(join(evm, 'preflight' + ext), '');

  // A name retired in one folder must survive in the other.
  const nested = [
    ['account', 'notifications', 'handles'],
    ['notes', 'handles', 'notifications'],
    ['payments', 'recall-types', 'return-types'],
    ['swaps', 'return-types', 'recall-types'],
  ];
  for (const [folder, retired, kept] of nested) {
    mkdirSync(join(src, folder));
    mkdirSync(join(dist, folder));
    for (const name of [retired, kept]) {
      for (const ext of ['.js', '.d.ts']) writeFileSync(join(dist, folder, name + ext), '');
    }
  }

  const path = [join(sdk, '../node_modules/.bin'), process.env.PATH].join(delimiter);
  execFileSync('npm', ['run', 'build'], { cwd: dir, env: { ...process.env, PATH: path } });
  assert.deepEqual(readdirSync(join(dir, 'dist')).sort(), ['accounts.d.ts', 'accounts.js', 'dapp', 'evm', 'extra.d.ts', 'extra.js', 'miden']);
  assert.deepEqual(readdirSync(dapp), []);
  assert.deepEqual(readdirSync(evm).sort(), ['prompt.d.ts', 'prompt.js']);
  const folders = nested.map(([folder]) => folder);
  assert.deepEqual(readdirSync(dist).sort(), [...stray, ...folders, 'accounts.d.ts', 'accounts.js', 'payment.d.ts', 'payment.js'].sort());
  for (const [folder, , kept] of nested) {
    assert.deepEqual(readdirSync(join(dist, folder)).sort(), [kept + '.d.ts', kept + '.js'], folder);
  }
});
