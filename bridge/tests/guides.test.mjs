import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const root = fileURLToPath(new URL('../', import.meta.resolve('@gotty/bridge')));

test('the bridge guide examples compile independently against the built package', () => {
  const examples = new Map();
  for (const name of ['README.md', 'NEAR.md']) {
    const guide = readFileSync(resolve(root, name), 'utf8');
    const blocks = [...guide.matchAll(/^```ts\r?\n([\s\S]*?)^```\r?$/gm)];
    assert.ok(blocks.length, 'No TypeScript examples in ' + name);
    blocks.forEach(([, code], i) => examples.set(resolve(root, name + '.' + (i + 1) + '.mts'), code));
  }

  // Resolve package exports as a host would, without the workspace source aliases.
  const options = {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.NodeNext, types: ['node'], noEmit: true,
    strict: true, exactOptionalPropertyTypes: true, noUncheckedIndexedAccess: true,
    noPropertyAccessFromIndexSignature: true, verbatimModuleSyntax: true, skipLibCheck: true,
  };
  const host = ts.createCompilerHost(options);
  const read = host.readFile;
  host.readFile = file => examples.get(file) ?? read(file);
  const program = ts.createProgram([...examples.keys()], options, host);
  const diagnostics = ts.getPreEmitDiagnostics(program);
  assert.equal(diagnostics.length, 0, ts.formatDiagnostics(diagnostics, host));
});
