import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const root = fileURLToPath(new URL('../', import.meta.resolve('@gotty/bridge')));
const manifest = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));

test('public declarations keep native Miden types out of the host application', () => {
  const files = new Set(Object.values(manifest.exports).map(entry => resolve(root, entry.replace(/\.js$/, '.d.ts'))));
  for (const file of files) {
    for (const { fileName } of ts.preProcessFile(readFileSync(file, 'utf8'), true, true).importedFiles) {
      assert.ok(!fileName.startsWith('@miden-sdk/'), file + ' exposes ' + fileName);
      if (!fileName.startsWith('.')) continue;
      const target = ts.resolveModuleName(fileName, file, { moduleResolution: ts.ModuleResolutionKind.Bundler }, ts.sys).resolvedModule;
      assert.ok(target, 'Missing declaration for ' + fileName + ' in ' + file);
      files.add(target.resolvedFileName);
    }
  }
});

// Follow emitted static imports and re-exports only. A dynamic import is a
// separate loading decision, even if it is in the same source module.
test('bridge entries load native Miden on demand and keep the provider implementations separate', () => {
  for (const [entry, target] of Object.entries(manifest.exports)) {
    const files = new Set([resolve(root, target)]);
    for (const file of files) {
      const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.ESNext);
      for (const statement of source.statements) {
        if (!ts.isImportDeclaration(statement) && !ts.isExportDeclaration(statement)) continue;
        const specifier = statement.moduleSpecifier;
        if (!specifier || !ts.isStringLiteral(specifier)) continue;
        const name = specifier.text;
        if (name.startsWith('.')) files.add(resolve(dirname(file), name));
        else {
          assert.ok(!name.startsWith('@miden-sdk/'), entry + ' loads ' + name + ' through ' + file);
          if (entry === '.') assert.match(name, /^viem(?:\/|$)/, 'Eager bridge dependency ' + name);
        }
      }
    }
    for (const [other, path] of Object.entries(manifest.exports)) {
      if (other !== entry) assert.ok(!files.has(resolve(root, path)), entry + ' eagerly loads ' + other);
    }
  }
});
