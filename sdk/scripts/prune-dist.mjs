import { readdirSync, unlinkSync } from 'node:fs';
import { join, relative } from 'node:path';

// TypeScript leaves old modules behind after a move. Retire only complete output
// pairs with no source. The archive check still reports stray or missing files.
const dist = join(import.meta.dirname, '../dist');
const sources = new Set(readdirSync(join(import.meta.dirname, '../src'), { recursive: true }));
const files = new Set(readdirSync(dist, { recursive: true, withFileTypes: true })
  .filter(entry => entry.isFile())
  .map(entry => relative(dist, join(entry.parentPath, entry.name))));
for (const file of files) {
  if (!file.endsWith('.js')) continue;
  const stem = file.slice(0, -3);
  if (!files.has(stem + '.d.ts') || sources.has(stem + '.ts')) continue;
  unlinkSync(join(dist, file));
  unlinkSync(join(dist, stem + '.d.ts'));
}
