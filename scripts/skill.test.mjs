import assert from 'node:assert/strict';
import { cpSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { consumerProject, installConsumer, root, runNode, subtest } from '../sdk/tests/browser/consumer.mjs';

const skill = '.agents/skills/gotty-miden';
const miden = '@miden-sdk/miden-sdk';

// These guides use inline links and plain Markdown headings. Ignore fenced examples.
function prose(file) {
  return readFileSync(file, 'utf8').replace(/^```[^\n]*\n[\s\S]*?^```[ \t]*$/gm, '');
}

function checkLinks(folder, doc) {
  const source = join(folder, doc);
  const links = new Set();
  for (const [, href] of prose(source).matchAll(/\]\(([^)]+)\)/g)) {
    const url = new URL(href, pathToFileURL(source));
    if (doc.startsWith('sdk/guides/') && url.origin === 'https://github.com' && url.pathname.startsWith('/0xrouss-miden/gotty/')) {
      // Archived testnet evidence belongs to the release on which it was recorded.
      if (url.pathname === '/0xrouss-miden/gotty/blob/sdk-v0.23.0/demo/README.md' && url.hash === '#testnet-evidence') continue;
      const current = url.pathname.match(/^\/0xrouss-miden\/gotty\/(?:blob|tree)\/main\/(.+)$/);
      assert.ok(current, href + ' in ' + doc + ' should refer to a current example');
      url.href = pathToFileURL(join(folder, current[1])).href + url.hash;
    }
    if (url.protocol !== 'file:') continue;
    const target = realpathSync(url);
    assert.ok(target.startsWith(folder + sep), href + ' in ' + doc + ' leaves its directory tree');
    const info = statSync(target);
    assert.ok(info.isDirectory() || info.size > 0, href + ' in ' + doc + ' points to an empty file');
    if (url.hash) {
      const headings = Array.from(prose(target).matchAll(/^#{1,6} +(.+)$/gm),
        ([, title]) => title.trim().toLowerCase().replace(/[^\p{L}\p{N} _-]/gu, '').replaceAll(' ', '-'));
      assert.ok(headings.includes(decodeURIComponent(url.hash.slice(1))), href + ' in ' + doc + ' points to a missing heading');
    }
    links.add(target);
  }
  return links;
}

test('the repository and agent instructions link to existing files and sections', () => {
  const docs = [
    'README.md', 'AGENTS.md', 'CONTRIBUTING.md', 'ARCHITECTURE.md', 'CHANGELOG.md', 'demo/README.md', 'examples/README.md',
    'examples/VERIFICATION.md', 'scripts/api/README.md', 'sdk/HISTORY.md', 'sdk/PLAN.md', 'trials/first-payment/README.md',
    'trials/first-payment/START.md', 'trials/first-payment/scorecard.md',
    ...readdirSync(join(root, 'sdk/guides')).filter(name => name.endsWith('.md')).map(name => 'sdk/guides/' + name),
  ];
  for (const doc of docs) checkLinks(realpathSync(root), doc);
});

function writeManifest(base, name, version) {
  const dir = join(base, 'node_modules', name);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, 'package.json');
  writeFileSync(path, JSON.stringify({ name, version }));
  return path;
}

test('the Gotty skill works outside the checkout', { timeout: 180_000 }, async t => {
  const alternate = join("billing$legacy's app", '.claude', 'skills', 'gotty-miden');
  const { dir } = await consumerProject(t, 'gotty-skill-', async (path, signal) => {
    cpSync(join(root, skill), join(path, alternate), { recursive: true });
    const workspace = join(path, 'workspace');
    cpSync(join(root, skill), join(workspace, 'browser app', skill), { recursive: true });
    // Finish installing before handing cleanup to t.after, even on timeout.
    await installConsumer(workspace, signal, { archive: process.env.GOTTY_SDK_TARBALL });
  });

  const app = join(dir, 'workspace', 'browser app');
  const folder = join(app, skill);
  const script = join(folder, 'scripts/check.mjs');
  const check = (...args) => runNode([script, ...args], { cwd: app, signal: t.signal });
  const sdk = join(dir, 'workspace/node_modules/@gotty/miden');
  assert.equal(realpathSync(sdk), sdk, 'Only modify a disposable install, never a linked SDK.');
  const file = join(sdk, 'package.json');
  const manifest = JSON.parse(readFileSync(file, 'utf8'));

  await subtest(t, 'ships its instructions, linked resources and troubleshooting sections together', () => {
    const links = checkLinks(folder, 'SKILL.md');
    assert.ok(links.has(script));
    for (const guide of ['payments.md', 'troubleshooting.md']) {
      assert.ok(links.has(join(folder, 'references', guide)), 'Link ' + guide + ' from the copied skill.');
    }
    for (const doc of readdirSync(folder, { recursive: true })) {
      if (doc !== 'SKILL.md' && doc.endsWith('.md')) checkLinks(folder, doc);
    }
  });

  await subtest(t, 'shows the actual checker path and reports a missing SDK in another app', async () => {
    const path = join(alternate, 'scripts/check.mjs');
    const literal = join(dir, path);
    const options = { cwd: dir, signal: t.signal };
    for (const flag of ['--help', '-h']) {
      const { stdout } = await runNode([path, flag], options);
      const lines = stdout.split(/\r?\n/);
      assert.deepEqual(lines.filter(line => line.includes(literal)), [literal], 'Show the literal path only on its own line.');
      assert.equal(lines[0], 'From the app directory, use node SCRIPT [--vite] [--dynamic] [--wallet-adapter]');
      assert.ok(lines.includes('Checks @gotty/miden, @gotty/miden/operations and @gotty/miden/dapp by default.'));
      assert.ok(lines.includes('  --wallet-adapter  Check the wallet adapter entry and its peer'));
    }
    await assert.rejects(runNode([path], options), { code: 1, stderr: /@gotty\/miden.*\.tgz/ });
  });

  await subtest(t, 'locates the hoisted SDK and guides without loading code or requiring adapters', async () => {
    assert.equal(manifest.exports['.'], './dist/index.js');
    writeFileSync(join(sdk, 'dist/index.js'), 'throw new Error("SDK was executed")');
    const { stdout } = await check();
    assert.ok(stdout.includes(manifest.name + '@' + manifest.version));
    assert.ok(stdout.includes(join(sdk, 'guides')));
    await assert.rejects(check('--dynamic'), { code: 1, stderr: /@dynamic-labs-sdk\/evm/ });
    await assert.rejects(check('--wallet-adapter'), { code: 1, stderr: /miden-wallet-adapter-base/ });
  });

  async function checkMissingFiles(entry, ...flags) {
    for (const suffix of ['.js', '.d.ts']) {
      const path = join(sdk, 'dist', entry + suffix);
      renameSync(path, path + '.bak');
      try {
        if (flags.length) await check();
        await assert.rejects(check(...flags), error => {
          assert.equal(error.code, 1);
          assert.equal(error.stderr.trim(),
            `Missing JS or declarations for @gotty/miden/${entry}. Build the SDK workspace or reinstall the verified archive.`);
          return true;
        });
      } finally {
        renameSync(path + '.bak', path);
      }
    }
  }

  await subtest(t, 'checks both checkout host files without optional adapter peers', async () => {
    await checkMissingFiles('dapp');
    await check();
  });

  await subtest(t, 'checks each optional entry independently of the installed peers', async () => {
    for (const name of Object.keys(manifest.peerDependenciesMeta)) {
      writeManifest(sdk, name, manifest.peerDependencies[name]);
    }
    await check('--dynamic', '--wallet-adapter');
    await checkMissingFiles('dynamic', '--dynamic');
    await checkMissingFiles('wallet-adapter', '--wallet-adapter');
    await check('--dynamic', '--wallet-adapter');
  });

  await subtest(t, 'distinguishes the SDK peer from the app copy used by Vite dedupe', async () => {
    const pin = manifest.peerDependencies[miden];
    writeManifest(sdk, miden, '0.0.0');
    await assert.rejects(check(), { code: 1, stderr: /@miden-sdk\/miden-sdk.*0\.0\.0/ });
    writeManifest(sdk, miden, pin);
    writeManifest(app, miden, '0.0.0');
    await check();
    await assert.rejects(check('--vite'), { code: 1, stderr: /Vite.*@miden-sdk\/miden-sdk.*0\.0\.0/ });
    writeManifest(app, miden, pin);
    await check('--vite');
  });

  await subtest(t, 'rejects unreadable, mislabeled and incomplete manifests', async scenario => {
    const original = readFileSync(file);
    const peer = writeManifest(sdk, miden, manifest.peerDependencies[miden]);
    const originalPeer = readFileSync(peer);
    scenario.after(() => writeFileSync(file, original));
    scenario.after(() => writeFileSync(peer, originalPeer));
    writeFileSync(peer, '{');
    await assert.rejects(check(), { code: 1, stderr: /Cannot read/ });
    writeFileSync(peer, JSON.stringify({ name: 'other', version: '0.0.0' }));
    await assert.rejects(check(), { code: 1, stderr: /Unexpected package/ });
    writeFileSync(peer, originalPeer);
    for (const version of [undefined, '', 1]) {
      writeFileSync(file, JSON.stringify({ ...manifest, version }));
      await assert.rejects(check(), { code: 1, stderr: /Unexpected package/ });
    }
    writeFileSync(file, JSON.stringify({ ...manifest, peerDependencies: {} }));
    await assert.rejects(check('--vite'), error => {
      assert.equal(error.code, 1);
      const required = Object.keys(manifest.peerDependencies).filter(name => !manifest.peerDependenciesMeta[name]?.optional);
      assert.deepEqual(error.stderr.trim().split(/\r?\n/).sort(),
        required.map(name => 'Missing peer declaration for ' + name).sort());
      return true;
    });
  });

  await subtest(t, 'reports incomplete guides, missing declarations and older archives', async () => {
    const guide = join(sdk, 'guides/durable-payment.ts');
    renameSync(guide, guide + '.bak');
    for (const entry of ['index', 'operations']) {
      const declaration = join(sdk, 'dist', entry + '.d.ts');
      renameSync(declaration, declaration + '.bak');
    }
    await assert.rejects(check(), error => {
      assert.equal(error.code, 1);
      assert.match(error.stderr, /Missing JS or declarations for @gotty\/miden\./);
      assert.match(error.stderr, /Missing JS or declarations for @gotty\/miden\/operations\./);
      assert.match(error.stderr, /Missing guides\/durable-payment\.ts/);
      return true;
    });
    delete manifest.exports['./operations'];
    writeFileSync(file, JSON.stringify(manifest));
    await assert.rejects(check(), {
      code: 1, stderr: /Missing @gotty\/miden\/operations\..*current private build.*guides\/wallet\.md.*Upgrade from 0\.23\.0/,
    });
    assert.match(readFileSync(join(sdk, 'guides/wallet.md'), 'utf8'), /^## Upgrade from 0\.23\.0$/m);
  });
});
