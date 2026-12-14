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

  // Only one of these modules moved out of each folder. The names alone are insufficient.
  for (const folder of ['account', 'notes']) {
    mkdirSync(join(src, folder));
    mkdirSync(join(dist, folder));
    for (const name of ['notifications', 'handles']) {
      for (const ext of ['.js', '.d.ts']) writeFileSync(join(dist, folder, name + ext), '');
    }
  }

  const path = [join(sdk, '../node_modules/.bin'), process.env.PATH].join(delimiter);
  execFileSync('npm', ['run', 'build'], { cwd: dir, env: { ...process.env, PATH: path } });
  assert.deepEqual(readdirSync(join(dir, 'dist')).sort(), ['accounts.d.ts', 'accounts.js', 'extra.d.ts', 'extra.js', 'miden']);
  assert.deepEqual(readdirSync(dist).sort(), [...stray, 'account', 'notes', 'accounts.d.ts', 'accounts.js', 'payment.d.ts', 'payment.js'].sort());
  assert.deepEqual(readdirSync(join(dist, 'account')).sort(), ['handles.d.ts', 'handles.js']);
  assert.deepEqual(readdirSync(join(dist, 'notes')).sort(), ['notifications.d.ts', 'notifications.js']);
});
