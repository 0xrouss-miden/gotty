import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { copyFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { consumerProject, installConsumer, launchConsumer, root, subtest } from './consumer.mjs';

test('the consumer fixture closes late resources and stops using a finished project', async t => {
  const late = Promise.withResolvers();
  const closed = [];
  let pending, dir, owner;
  await subtest(t, 'start a resource that outlives its project', async child => {
    owner = child;
    const project = await consumerProject(child, 'gotty-lifetime-');
    dir = project.dir;
    await project.open(() => ({ close: () => closed.push('server') }));
    await project.open(() => ({ close: () => closed.push('browser') }));
    pending = project.open(() => late.promise);
  });
  assert.deepEqual(closed, ['browser', 'server']);
  await assert.rejects(readdir(dir), { code: 'ENOENT' });
  late.resolve({ close: () => closed.push('late') });
  await assert.rejects(pending, error => error === owner.signal.reason);
  assert.deepEqual(closed, ['browser', 'server', 'late']);
  await assert.rejects(subtest(owner, 'too late', () => assert.fail()), error => error === owner.signal.reason);

  const parent = new AbortController();
  const interrupted = { signal: parent.signal, test: () => parent.abort() };
  await assert.rejects(subtest(interrupted, 'interrupted'), error => error === parent.signal.reason);
});

test('a clean consumer compiles the installed guides and public types', { timeout: 480_000 }, async t => {
  const { dir } = await consumerProject(t, 'gotty-types-');
  await installConsumer(dir, t.signal, { archive: process.env.GOTTY_SDK_TARBALL });
  await copyFile(new URL('./consumer-types.ts', import.meta.url), join(dir, 'consumer-types.ts'));
  const guides = ['first-payment.ts', 'durable-payment.ts'];
  for (const guide of guides) await copyFile(join(dir, 'node_modules/@gotty/miden/guides', guide), join(dir, guide));
  for (const [module, resolution] of [['esnext', 'bundler'], ['nodenext', 'nodenext']]) {
    await subtest(t, 'strict TypeScript with ' + resolution + ' resolution', { timeout: 210_000 }, async check => {
      await promisify(execFile)(process.execPath, [join(root, 'node_modules/typescript/bin/tsc'), '--noEmit', '--strict', '--exactOptionalPropertyTypes',
        '--skipLibCheck', 'false', '--module', module, '--moduleResolution', resolution, '--target', 'es2022',
        '--lib', 'ESNext,DOM,DOM.Iterable', 'consumer-types.ts', ...guides], { cwd: dir, signal: check.signal })
        .catch(error => { throw new Error(error.stdout || error.message, { cause: error }); });
    });
  }
});

test('a clean consumer bundles the guide and discovers the same owner through either EVM input', { timeout: 180_000 }, async t => {
  const { dir, page, origin } = await launchConsumer(t, 'package.js');
  await subtest(t, 'the installed package selects the browser and Node stores without workspace aliases', async () => {
    const cwd = join(dir, 'node_modules/@gotty/miden');
    for (const runtime of ['node', 'browser']) {
      const conditions = runtime === 'browser' ? ['--conditions=browser'] : [];
      const { stdout } = await promisify(execFile)(process.execPath, [...conditions, '--input-type=module', '--eval', `
        const { createSessionStore } = await import('#session-store');
        const store = await createSessionStore();
        try { console.log(import.meta.resolve('#session-store')); }
        finally { await store.remove(); }
      `], { cwd, signal: t.signal });
      assert.ok(stdout.trim().endsWith('/dist/miden/account/store-' + runtime + '.js'));
    }
  });
  const installed = await readdir(join(dir, 'node_modules'));
  assert.ok(!installed.includes('@dynamic-labs-sdk'));
  assert.ok(!installed.includes('react'));
  assert.ok(!(await readdir(join(dir, 'node_modules/@miden-sdk'))).includes('miden-wallet-adapter-base'));

  const requests = [];
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    requests.push(url);
    return url.origin === origin ? route.continue() : route.abort();
  });
  const signer = privateKeyToAccount(generatePrivateKey());
  const domains = [];
  await page.exposeFunction('signForTest', data => {
    domains.push(data.domain.name);
    assert.equal(data.domain.name, 'Guardian Key Discovery');
    return signer.signTypedData(data);
  });
  await page.goto(origin);
  assert.equal(await page.evaluate(() => typeof window.openPayments), 'function');
  assert.ok(!requests.some(url => url.pathname.endsWith('.wasm')), 'The initial page should leave Miden unloaded.');
  const [provider, callback] = await page.evaluate(address => window.discover(address), signer.address);
  assert.match(provider, /^0x[0-9a-f]{64}$/);
  assert.equal(provider, callback);
  assert.equal(domains.length, 2);
  assert.ok(requests.every(url => url.origin === origin), 'Key discovery should work without contacting testnet.');
});

test('the installed browser SDK imports and locally proves a private claim on MockChain', { timeout: 240_000 }, async t => {
  const { page, origin } = await launchConsumer(t, 'claim.js');
  const external = [];
  await page.context().route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin === origin && route.request().method() === 'GET') return route.continue();
    external.push(url.origin);
    return route.abort();
  });
  const signer = privateKeyToAccount(generatePrivateKey());
  let approvals = 0;
  await page.exposeFunction('signForTest', data => {
    if (data.primaryType === 'MidenTransaction') approvals++;
    else assert.equal(data.domain.name, 'Guardian Key Discovery');
    return signer.signTypedData(data);
  });
  await page.goto(origin);
  await page.waitForFunction(() => typeof window.claimOnDevice === 'function');
  const { receipt, expected, ...claim } = await page.evaluate(address => window.claimOnDevice(address), signer.address);
  assert.deepEqual(external, []);
  assert.equal(approvals, 1);
  assert.deepEqual(claim, {
    recovered: true, notes: 1, amount: 10_000n, balance: 10_000n, checkpoints: 2, beforeSignature: true, removed: true,
  });
  assert.deepEqual(receipt, expected);
});
