import assert from 'node:assert/strict';
import { cp, mkdir, readFile, realpath, rename, writeFile } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { test } from 'node:test';
import { consumerProject, installConsumer, root, runNode, subtest } from '../sdk/tests/browser/consumer.mjs';

const skill = '.agents/skills/gotty-miden';

test('the Gotty skill works outside the checkout', { timeout: 180_000 }, async t => {
  const { dir } = await consumerProject(t, 'gotty-skill-');
  const app = join(dir, 'browser app');
  const script = join(app, skill, 'scripts/check.mjs');
  await cp(join(root, skill), join(app, skill), { recursive: true });
  const check = (...args) => runNode([script, ...args], { cwd: app, signal: t.signal });

  await subtest(t, 'ships its instructions and relative references together', async () => {
    const folder = join(app, skill);
    const instructions = await readFile(join(folder, 'SKILL.md'), 'utf8');
    const links = Array.from(instructions.matchAll(/\]\(([^)#]+)\)/g), match => match[1]);
    assert.ok(links.includes('scripts/check.mjs'));
    for (const target of links) {
      const file = join(folder, target);
      assert.ok((await realpath(file)).startsWith(folder + sep));
      assert.ok((await readFile(file)).length > 0);
    }
  });

  await subtest(t, 'reports a missing SDK without installing it', async () => {
    await check('--help');
    await assert.rejects(check(), { code: 1, stderr: /@gotty\/miden.*\.tgz/ });
  });

  // Use an isolated, hoisted npm install. No workspace symlinks or optional wallets.
  await installConsumer(dir, t.signal, { archive: process.env.GOTTY_SDK_TARBALL });
  const sdk = join(dir, 'node_modules/@gotty/miden');
  assert.equal(await realpath(sdk), sdk, 'Only modify a disposable install, never a linked SDK.');
  const manifest = JSON.parse(await readFile(join(sdk, 'package.json'), 'utf8'));

  await subtest(t, 'locates the packed SDK and guides without loading its code', async () => {
    assert.equal(manifest.exports['.'], './dist/index.js');
    await writeFile(join(sdk, 'dist/index.js'), 'throw new Error("SDK was executed")');
    const { stdout } = await check();
    assert.ok(stdout.includes(manifest.name + '@' + manifest.version));
    assert.ok(stdout.includes(join(sdk, 'guides')));
    await assert.rejects(check('--dynamic'), { code: 1, stderr: /@dynamic-labs-sdk\/evm/ });
    await assert.rejects(check('--wallet-adapter'), { code: 1, stderr: /miden-wallet-adapter-base/ });
  });

  await subtest(t, 'reads peer pins from the installed SDK and detects an incompatible nearer peer', async () => {
    const name = '@miden-sdk/miden-sdk';
    const peer = join(sdk, 'node_modules', name);
    await mkdir(peer, { recursive: true });
    const setVersion = version => writeFile(join(peer, 'package.json'), JSON.stringify({ name, version }));
    await setVersion('0.0.0');
    await assert.rejects(check(), { code: 1, stderr: /@miden-sdk\/miden-sdk.*0\.0\.0/ });
    await setVersion(manifest.peerDependencies[name]);
    await check();
  });

  await subtest(t, 'reports incomplete guides, missing declarations and older archives', async () => {
    const guide = join(sdk, 'guides/durable-payment.ts');
    const declaration = join(sdk, 'dist/operations.d.ts');
    await rename(guide, guide + '.bak');
    await rename(declaration, declaration + '.bak');
    await assert.rejects(check(), { code: 1, stderr: /\.\/operations[\s\S]*durable-payment\.ts/ });
    delete manifest.exports['./operations'];
    await writeFile(join(sdk, 'package.json'), JSON.stringify(manifest));
    await assert.rejects(check(), { code: 1, stderr: /@gotty\/miden\/operations/ });
  });
});
