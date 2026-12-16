// Inspect an npm install without loading the app, a wallet, or Miden's WASM.
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';

const usage = 'From the app directory, run node .agents/skills/gotty-miden/scripts/check.mjs [--dynamic] [--wallet-adapter]';
const isFile = path => statSync(path, { throwIfNoEntry: false })?.isFile();
const sdk = '@gotty/miden';
const guides = ['account.md', 'checkout.md', 'durable-payment.ts', 'first-payment.ts', 'payments.md',
  'private-notes.md', 'react.md', 'recovery.md', 'swaps.md', 'wallet.md'];

// Walk npm's local node_modules tree. Resolve workspace links before looking up peers.
function installed(start, name) {
  for (let dir = start; ; dir = dirname(dir)) {
    const root = join(dir, 'node_modules', name);
    const file = join(root, 'package.json');
    if (isFile(file)) {
      let manifest;
      try { manifest = JSON.parse(readFileSync(file, 'utf8')); }
      catch { throw new Error('Cannot read ' + file); }
      if (manifest?.name !== name || typeof manifest.version !== 'string' || !manifest.version) throw new Error('Unexpected package in ' + file);
      return { root: realpathSync(root), manifest };
    }
    if (dir === dirname(dir)) return;
  }
}

function check(flags) {
  const pkg = installed(process.cwd(), sdk);
  if (!pkg) throw new Error('Missing @gotty/miden. Install the approved private .tgz in this app or run npm ci in the Gotty checkout.');
  const { root, manifest } = pkg;
  console.log(sdk + '@' + manifest.version, root);
  if (!manifest.exports?.['./operations']) {
    throw new Error('Missing @gotty/miden/operations. Check the migration guide and use the current private build.');
  }

  const issues = [];
  const entries = ['.', './operations'];
  if (flags.dynamic) entries.push('./dynamic');
  if (flags['wallet-adapter']) entries.push('./dapp', './wallet-adapter');
  for (const key of entries) {
    const file = manifest.exports[key];
    if (typeof file !== 'string' || !file.endsWith('.js') ||
        !isFile(join(root, file)) || !isFile(join(root, file.slice(0, -3) + '.d.ts'))) {
      issues.push('Missing JS or declarations for ' + key + '. Build the SDK workspace or reinstall the verified archive.');
    }
  }

  // Gotty pins exact versions. A plain wallet needs neither optional adapter.
  const peers = ['@miden-sdk/miden-sdk', '@openzeppelin/guardian-client', '@openzeppelin/miden-multisig-client'];
  if (flags.dynamic) peers.push('@dynamic-labs-sdk/client', '@dynamic-labs-sdk/evm');
  if (flags['wallet-adapter']) peers.push('@miden-sdk/miden-wallet-adapter-base');
  for (const name of peers) {
    const expected = manifest.peerDependencies?.[name];
    const actual = installed(root, name)?.manifest.version;
    if (!expected) issues.push('Missing peer declaration for ' + name);
    else if (actual !== expected) issues.push(name + ' requires ' + expected + ', found ' + (actual ?? 'no installation'));
    else console.log(name + '@' + actual);
  }
  for (const file of ['README.md', ...guides.map(name => 'guides/' + name)]) {
    if (!isFile(join(root, file))) issues.push('Missing ' + file);
  }
  if (issues.length) throw new Error(issues.join('\n'));
  console.log('Read', join(root, 'README.md'), 'and the relevant files in', join(root, 'guides'));
}

try {
  const { values } = parseArgs({
    options: { help: { type: 'boolean' }, dynamic: { type: 'boolean' }, 'wallet-adapter': { type: 'boolean' } },
  });
  if (values.help) console.log(usage);
  else check(values);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
