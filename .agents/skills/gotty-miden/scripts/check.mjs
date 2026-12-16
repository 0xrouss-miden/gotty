// Inspect an npm install without loading the app, a wallet, or Miden's WASM.
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';

const isFile = path => statSync(path, { throwIfNoEntry: false })?.isFile();
const sdk = '@gotty/miden';
const miden = '@miden-sdk/miden-sdk';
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
    throw new Error('Missing @gotty/miden/operations. In the current private build, see guides/wallet.md under “Upgrade from 0.23.0”.');
  }

  const issues = [];
  const entries = ['.', './operations', './dapp'];
  if (flags.dynamic) entries.push('./dynamic');
  if (flags['wallet-adapter']) entries.push('./wallet-adapter');
  for (const key of entries) {
    const file = manifest.exports[key];
    if (typeof file !== 'string' || !file.endsWith('.js') ||
        !isFile(join(root, file)) || !isFile(join(root, file.slice(0, -3) + '.d.ts'))) {
      // Turn "." and "./operations" into the import paths an app uses.
      const specifier = sdk + key.slice(1);
      issues.push('Missing JS or declarations for ' + specifier + '. Build the SDK workspace or reinstall the verified archive.');
    }
  }

  // Gotty pins exact versions. A plain wallet needs neither optional adapter.
  const peers = [miden, '@openzeppelin/guardian-client', '@openzeppelin/miden-multisig-client'];
  if (flags.dynamic) peers.push('@dynamic-labs-sdk/client', '@dynamic-labs-sdk/evm');
  if (flags['wallet-adapter']) peers.push('@miden-sdk/miden-wallet-adapter-base');
  function checkPeer(start, name, expected, label = '') {
    const peer = installed(start, name);
    const actual = peer?.manifest.version;
    if (actual !== expected) {
      const found = peer ? actual + ' in ' + peer.root : 'no installation';
      issues.push(label + name + ' requires ' + expected + ', found ' + found);
    } else console.log(label + name + '@' + actual, peer.root);
  }
  for (const name of peers) {
    const expected = manifest.peerDependencies?.[name];
    if (!expected) {
      issues.push('Missing peer declaration for ' + name);
      continue;
    }
    checkPeer(root, name, expected);
    // The documented Vite resolve.dedupe setting resolves Miden from the app root.
    if (flags.vite && name === miden) checkPeer(process.cwd(), name, expected, 'Vite root ');
  }
  for (const file of ['README.md', ...guides.map(name => 'guides/' + name)]) {
    if (!isFile(join(root, file))) issues.push('Missing ' + file);
  }
  if (issues.length) throw new Error(issues.join('\n'));
  console.log('Read', join(root, 'README.md'), 'and the relevant files in', join(root, 'guides'));
}

try {
  const { values } = parseArgs({
    options: {
      help: { type: 'boolean', short: 'h' }, vite: { type: 'boolean' },
      dynamic: { type: 'boolean' }, 'wallet-adapter': { type: 'boolean' },
    },
  });
  if (values.help) {
    console.log('From the app directory, use node SCRIPT [--vite] [--dynamic] [--wallet-adapter]');
    // Keep the path literal. Shell quoting differs between platforms.
    console.log('Pass the following path as the SCRIPT argument');
    console.log(process.argv[1]);
    console.log('Checks @gotty/miden, @gotty/miden/operations and @gotty/miden/dapp by default.');
    console.log('  --vite            Also check the Miden peer at the Vite app root');
    console.log('  --dynamic         Check the Dynamic connector and its peers');
    console.log('  --wallet-adapter  Check the wallet adapter entry and its peer');
  } else check(values);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
