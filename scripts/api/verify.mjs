import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { relative, resolve, sep } from 'node:path';
import ts from 'typescript';

const here = import.meta.dirname;
const sdk = resolve(process.argv[2] ?? resolve(here, '../../sdk'));
const baseline = resolve(here, 'dev.1.d.ts');
const additions = resolve(here, 'additions.d.ts');
const probe = resolve(here, 'consumer.ts');
const manifest = JSON.parse(readFileSync(resolve(sdk, 'package.json'), 'utf8'));
const options = {
  strict: true, exactOptionalPropertyTypes: true, noEmit: true, allowImportingTsExtensions: true, types: [],
  target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
};
const roots = [baseline, additions, ...Object.values(manifest.exports).map(file => resolve(sdk, file.replace(/\.js$/, '.d.ts')))];
const program = ts.createProgram(roots, options);
const checker = program.getTypeChecker();
const previous = new Map(checker.getAmbientModules().map(symbol => [symbol.name.slice(1, -1), symbol]));

function validate(project, files) {
  const errors = files.flatMap(file => [
    ...project.getSyntacticDiagnostics(file), ...project.getSemanticDiagnostics(file),
  ]);
  if (errors.length) {
    const format = { getCanonicalFileName: name => name, getCurrentDirectory: process.cwd, getNewLine: () => '\n' };
    throw new Error(ts.formatDiagnosticsWithColorAndContext(errors, format));
  }
}

const dist = resolve(sdk, 'dist') + sep;
const declarations = program.getSourceFiles().filter(file => file.isDeclarationFile && resolve(file.fileName).startsWith(dist));
validate(program, [baseline, additions].map(file => program.getSourceFile(file)).concat(declarations));

// Mutual assignment accepts nested `any`, e.g. a callback taking readonly any[].
// Inspect only the SDK declarations reached from its public entry points.
for (const file of declarations) {
  function visit(node) {
    if (node.kind === ts.SyntaxKind.AnyKeyword) {
      const { line, character } = file.getLineAndCharacterOfPosition(node.getStart(file));
      assert.fail(`${relative(sdk, file.fileName)}:${line + 1}:${character + 1} contains an explicit any type`);
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
}

const entries = Object.keys(manifest.exports);
const referenceEntries = [...previous.keys()].filter(name => name === '@gotty/previous' ||
  (name.startsWith('@gotty/previous/') && !name.startsWith('@gotty/previous/dist/')));
assert.deepEqual(entries.map(key => '@gotty/previous' + key.slice(1)).sort(), referenceEntries.sort(), 'Package entry points changed');

function exportsOf(symbol) {
  return new Map(checker.getExportsOfModule(symbol).map(item => [item.name,
    item.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(item) : item]));
}

// Compare overloads in declaration order. Only the parameter names and comments
// can change freely. Private fields make class constructors nominal, so compare
// their public declarations separately from the structural consumer tests.
const printer = ts.createPrinter({ removeComments: true });
function signature(node) {
  const result = ts.transform(node, [context => {
    let i = 0;
    function visit(child) {
      if (ts.isStringLiteral(child) && ts.isLiteralTypeNode(child.parent) && ts.isImportTypeNode(child.parent.parent) &&
          (child.text.startsWith('.') || child.text.startsWith('@gotty/previous'))) {
        return ts.factory.createStringLiteral('sdk');
      }
      if (ts.isParameter(child) && child.name.getText() !== 'this') {
        return ts.factory.updateParameterDeclaration(child, child.modifiers, child.dotDotDotToken,
          ts.factory.createIdentifier('arg' + i++), child.questionToken, ts.visitNode(child.type, visit), child.initializer);
      }
      return ts.visitEachChild(child, visit, context);
    }
    return child => ts.visitNode(child, visit);
  }]);
  const text = printer.printNode(ts.EmitHint.Unspecified, result.transformed[0], node.getSourceFile());
  result.dispose();
  return text.replace(/^export declare /, 'export ');
}

function classContract(symbol) {
  const declaration = symbol.declarations.find(ts.isClassDeclaration);
  const members = declaration.members.filter(node => !(node.name && ts.isPrivateIdentifier(node.name)) &&
    !(ts.getCombinedModifierFlags(node) & ts.ModifierFlags.Private));
  // Inherited EventEmitter methods return 'this', which includes the two
  // distinct private brands. Test the base and the declared API separately.
  const keys = members.filter(node => node.name && ts.isIdentifier(node.name) &&
      !(ts.getCombinedModifierFlags(node) & (ts.ModifierFlags.Static | ts.ModifierFlags.Protected)))
    .map(node => JSON.stringify(node.name.text));
  return {
    abstract: Boolean(ts.getCombinedModifierFlags(declaration) & ts.ModifierFlags.Abstract),
    bases: declaration.heritageClauses?.map(signature),
    members: members.map(signature),
    keys: [...new Set(keys)].join(' | ') || 'never',
    staticMethods: members.filter(node => ts.isMethodDeclaration(node) && ts.isIdentifier(node.name) &&
      ts.getCombinedModifierFlags(node) & ts.ModifierFlags.Static).map(node => node.name.text),
  };
}

// Check every public proof mode, including the default, plus the read-only wallet adapter.
const modes = ['', "<'local'>", "<'remote'>", "<'local' | 'remote'>"];

const lines = [readFileSync(resolve(here, 'assertions.ts'), 'utf8')];
let types = 0, names = 0;
for (const [i, entry] of entries.entries()) {
  const reference = '@gotty/previous' + entry.slice(1);
  const actual = program.getSourceFile(roots[i + 2]);
  assert.ok(actual, 'Missing declarations for ' + entry);
  const before = exportsOf(previous.get(reference));
  const after = exportsOf(checker.getSymbolAtLocation(actual));
  assert.deepEqual([...after.keys()].sort(), [...before.keys()].sort(), 'Export names changed in ' + entry);
  const path = relative(here, actual.fileName).split(sep).join('/').replace(/\.d\.ts$/, '.js');
  lines.push("import type * as Old" + i + " from '" + reference + "';", "import type * as New" + i + " from './" + path + "';");

  for (const [name, old] of before) {
    const next = after.get(name);
    const label = entry + ' ' + name;
    names++;
    const kind = ts.SymbolFlags.Type | ts.SymbolFlags.Value;
    assert.equal(next.flags & kind, old.flags & kind, label);
    const prior = old.declarations[0], current = next.declarations[0];
    assert.deepEqual(current.typeParameters?.map(signature), prior.typeParameters?.map(signature), label);
    if (old.flags & ts.SymbolFlags.Class) {
      const contract = classContract(old);
      assert.deepEqual(classContract(next), contract, label);
      const variants = prior.typeParameters?.[0].name.text === 'Mode' ? modes
        : name === 'GottyWalletAdapter' ? ['', '<GottyAssetAdapterOptions>'] : [''];
      for (const [n, variant] of variants.entries()) {
        const pick = side => {
          const suffix = variant.replace('GottyAssetAdapterOptions', side + i + '.GottyAssetAdapterOptions');
          return 'Pick<' + side + i + '.' + name + suffix + ', ' + contract.keys + '>';
        };
        lines.push('type Instance' + names + '_' + name + n + ' = Assert<Compatible<' + pick('Old') + ', ' + pick('New') + '>>; // ' + label);
      }
      const constructor = side => 'ConstructorShape<typeof ' + side + i + '.' + name + '>';
      lines.push('type Constructor' + names + '_' + name + ' = Assert<Compatible<' + constructor('Old') + ', ' + constructor('New') + '>>; // ' + label);
      // Parameters<T> only sees the last overload. Infer all overloads together.
      for (const method of new Set(contract.staticMethods)) {
        const overloads = contract.staticMethods.filter(key => method === key);
        const id = 'Static' + names + '_' + name + '_' + method;
        const calls = overloads.map((_, n) => '(...args: infer A' + n + '): infer R' + n).join('; ');
        const shapes = overloads.map((_, n) => 'StaticCall<A' + n + ', R' + n + '>').join(', ');
        lines.push('type ' + id + 'Calls<T> = T extends { ' + calls + ' } ? [' + shapes + '] : never;');
        const args = side => id + 'Calls<typeof ' + side + i + '.' + name + '.' + method + '>';
        lines.push('type ' + id + ' = Assert<Compatible<' + args('Old') + ', ' + args('New') + '>>; // ' + label);
      }
      continue;
    }
    if (old.flags & ts.SymbolFlags.Function) {
      assert.deepEqual(next.declarations.map(signature), old.declarations.map(signature), label);
    }
    if (old.flags & ts.SymbolFlags.Value) {
      lines.push('type Value' + names + '_' + name + ' = Assert<Compatible<typeof Old' + i + '.' + name + ', typeof New' + i + '.' + name + '>>; // ' + label);
    }
    if (old.flags & ts.SymbolFlags.Type) {
      const variants = prior.typeParameters?.[0].name.text === 'Mode' ? modes : [''];
      for (const mode of variants) {
        const type = '.' + name + mode;
        // Check reviewed additive fields explicitly. All prior fields and overloads remain bidirectional.
        const extra = entry === './dapp' && name === 'PaymentFrameOptions'
          ? ' & { onPreparationError?: (error: unknown) => void }'
          : entry === '.' && name === 'ConnectMidenOptions'
          ? ' & { reconnect?: { profile: string; session?: string } }'
          : entry === '.' && ['SwapOfferOptions', 'RestoreSwapOfferOptions', 'SwapReturnOptions'].includes(name)
          ? ' & { signal?: AbortSignal }'
          : name === 'AccountSnapshot'
            ? " & { recoveryError?: 'missing_notes' | 'search_failed' | 'import_failed'; historyUnavailable?: true; guardianSessionExpiresAt?: number }"
            : '';
        lines.push('type Contract' + ++types + '_' + name + ' = Assert<Compatible<Old' + i + type + extra + ', New' + i + type + '>>; // ' + label);
      }
    }
  }
}

// Keep the generated TypeScript consumer in memory so concurrent checks never
// rewrite a fixture or leave test declarations in the package.
const host = ts.createCompilerHost(options);
const source = ts.createSourceFile(probe, lines.join('\n'), options.target, true);
const getSourceFile = host.getSourceFile.bind(host);
host.getSourceFile = (file, ...args) => resolve(file) === probe ? source : getSourceFile(file, ...args);
const consumer = ts.createProgram({ rootNames: [baseline, additions, probe], options, host });
validate(consumer, [consumer.getSourceFile(probe)]);
console.log('API verified against dev.1 · ' + entries.length + ' entries · ' + names + ' names · ' + types + ' bidirectional type checks');
