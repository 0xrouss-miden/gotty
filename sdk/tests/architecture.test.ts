import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const sdk = fileURLToPath(new URL('../', import.meta.url));
const manifest: { exports: Record<string, string>; imports: { '#session-store': Record<string, string> };
  dependencies: Record<string, string>; peerDependencies: Record<string, string> } =
  JSON.parse(readFileSync(join(sdk, 'package.json'), 'utf8'));

const isDynamic = (name: string) => name.startsWith('@dynamic-labs-sdk/') || name.startsWith('@dynamic-labs/');

test('host apps and integration examples import only public SDK entries, including lazy and type imports', () => {
  const entries = new Set(Object.keys(manifest.exports).map(entry => '@gotty/miden' + entry.slice(1)));
  // The demo and the guides have source aliases. A path that works through those aliases
  // may be unavailable when the same component is copied into an installed consumer.
  for (const root of ['../demo/src', 'guides', 'examples', '../examples/privy', '../examples/reown',
    '../examples/shared', '../examples/checkout', '../examples/adapter-checkout']) {
    const dir = resolve(sdk, root);
    for (const relative of readdirSync(dir, { recursive: true, encoding: 'utf8' })) {
      if (!/\.[cm]?[jt]sx?$/.test(relative)) continue;
      const file = join(dir, relative);
      for (const { fileName: name } of ts.preProcessFile(readFileSync(file, 'utf8'), true, true).importedFiles) {
        if (name === '@gotty/miden' || name.startsWith('@gotty/miden/')) {
          assert.ok(entries.has(name), file + ' imports unsupported SDK entry ' + name);
        } else if (name.startsWith('.')) {
          const target = resolve(dirname(file), name);
          for (const internal of ['src', 'dist']) {
            assert.ok(!target.startsWith(join(sdk, internal) + sep), file + ' imports SDK internals via ' + name);
          }
        }
      }
    }
  }
});

// Inspect static imports and re-exports in emitted JS. A type-only edge or an
// on-demand import must not make a checkout frame pay for the account client.
function eagerImports(file: string) {
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.ESNext);
  const imports: string[] = [];
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) && !ts.isExportDeclaration(statement)) continue;
    const specifier = statement.moduleSpecifier;
    if (!specifier || !ts.isStringLiteral(specifier)) continue;
    const name = specifier.text;
    if (name === '#session-store') {
      for (const store of Object.values(manifest.imports[name])) imports.push(resolve(sdk, store));
    } else if (name.startsWith('.')) {
      imports.push(resolve(dirname(file), name));
    } else imports.push(name);
  }
  return imports;
}

test('compiled SDK modules have no static import cycles or missing internal targets', () => {
  const seen = new Set<string>();
  const visiting = new Set<string>();
  function visit(file: string) {
    if (seen.has(file)) return;
    assert.ok(!visiting.has(file), 'Import cycle through ' + [...visiting, file].join(' → '));
    visiting.add(file);
    for (const name of eagerImports(file)) {
      if (name.startsWith(sdk)) visit(name);
    }
    visiting.delete(file);
    seen.add(file);
  }
  const dist = join(sdk, 'dist');
  for (const file of readdirSync(dist, { recursive: true, encoding: 'utf8' })) if (file.endsWith('.js')) visit(join(dist, file));
});

test('all emitted imports, including lazy chunks and workers, resolve inside the package or to declared dependencies', () => {
  const dist = join(sdk, 'dist');
  const files = new Set(readdirSync(dist, { recursive: true, encoding: 'utf8' })
    .filter(name => name.endsWith('.js')).map(name => resolve(dist, name)));
  const dependencies = new Set([...Object.keys(manifest.dependencies), ...Object.keys(manifest.peerDependencies)]);
  for (const file of files) {
    const code = readFileSync(file, 'utf8');
    const targets = ts.preProcessFile(code, true, true).importedFiles.map(entry => entry.fileName);
    for (const match of code.matchAll(/new URL\(['"]([^'"]+)['"],\s*import\.meta\.url\)/g)) targets.push(match[1]);
    for (const name of targets) {
      if (name.startsWith('.')) assert.ok(files.has(resolve(dirname(file), name)), file + ' imports missing ' + name);
      else if (name.startsWith('node:')) assert.equal(file, resolve(sdk, manifest.imports['#session-store'].node));
      else if (name !== '#session-store') {
        const pkg = name.split('/').slice(0, name.startsWith('@') ? 2 : 1).join('/');
        assert.ok(dependencies.has(pkg), file + ' imports undeclared ' + name);
      }
    }
  }
});

test('lightweight package entries leave Miden, proving and optional wallets behind their import boundaries', () => {
  assert.deepEqual(Object.keys(manifest.exports).sort(), [
    '.', './dapp', './dynamic', './miden', './miden/amount', './miden/errors', './operations', './signer', './wallet-adapter',
  ]);
  for (const [entry, target] of Object.entries(manifest.exports)) {
    const pending = new Set([resolve(sdk, target)]);
    for (const file of pending) {
      for (const name of eagerImports(file)) {
        if (name.startsWith(sdk)) pending.add(name);
        else if (isDynamic(name)) assert.equal(entry, './dynamic', entry + ' loads Dynamic');
        else if (name.startsWith('@miden-sdk/miden-wallet-adapter-base')) assert.equal(entry, './wallet-adapter', entry + ' loads the adapter');
        else if (/^(@miden-sdk\/|@openzeppelin\/|node:)/.test(name)) assert.equal(entry, './miden', entry + ' loads ' + name);
      }
    }
  }
});

// A type re-export through a runtime module can pull the native client into a
// strict TypeScript consumer even when the JS entry point stays lightweight.
test('application declarations keep native and optional peer types behind their own entries', () => {
  for (const entry of Object.keys(manifest.exports)) {
    const pending = new Set([resolve(sdk, manifest.exports[entry].replace(/\.js$/, '.d.ts'))]);
    for (const file of pending) {
      for (const { fileName } of ts.preProcessFile(readFileSync(file, 'utf8')).importedFiles) {
        if (fileName.startsWith('.')) {
          const target = ts.resolveModuleName(fileName, file, { moduleResolution: ts.ModuleResolutionKind.Bundler }, ts.sys).resolvedModule;
          assert.ok(target, 'Missing declaration for ' + fileName + ' in ' + file);
          pending.add(target.resolvedFileName);
        } else if (entry === './wallet-adapter') {
          assert.match(fileName, /^@miden-sdk\/miden-wallet-adapter-base(?:\/|$)/, 'Adapter imports ' + fileName + ' through ' + file);
        } else if (fileName === '@openzeppelin/miden-multisig-client') {
          assert.equal(entry, './signer', entry + ' imports the multisig client through ' + file);
        } else if (isDynamic(fileName)) {
          assert.equal(entry, './dynamic', entry + ' imports Dynamic through ' + file);
        } else {
          assert.ok(fileName === 'viem' || fileName === '@openzeppelin/guardian-client',
            entry + ' imports ' + fileName + ' through ' + file);
        }
      }
    }
  }
});
