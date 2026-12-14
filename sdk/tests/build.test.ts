import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

test('an incremental SDK build retires moved modules and leaves stray files visible to the package check', t => {
  const dir = mkdtempSync(join(tmpdir(), 'gotty-build-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = join(dir, 'scripts', 'prune-dist.mjs');
  const dist = join(dir, 'dist', 'proving');
  mkdirSync(join(dir, 'scripts'));
  mkdirSync(join(dir, 'src', 'proving'), { recursive: true });
  mkdirSync(dist, { recursive: true });
  copyFileSync(new URL('../scripts/prune-dist.mjs', import.meta.url), script);
  writeFileSync(join(dir, 'src', 'proving', 'local.worker.ts'), '');
  const current = ['local.worker.d.ts', 'local.worker.js', 'stray.d.ts', 'unknown.js', 'unexpected.txt'];
  for (const name of [...current, 'moved.js', 'moved.d.ts']) writeFileSync(join(dist, name), '');
  execFileSync(process.execPath, [script], { cwd: dir });
  assert.deepEqual(readdirSync(dist).sort(), current.sort());
});
