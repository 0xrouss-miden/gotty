import assert from 'node:assert/strict';
import { copyFile, mkdir, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { consumerProject, installConsumer, launchConsumer, root, runNode, subtest } from './consumer.mjs';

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

test('the consumer fixture removes build outputs written after cancellation', async () => {
  const owner = new AbortController();
  const t = { signal: owner.signal, after: () => assert.fail('Cannot transfer a cancelled build to the test') };
  let dir;
  await assert.rejects(consumerProject(t, 'gotty-build-', async path => {
    dir = path;
    owner.abort();
    await mkdir(join(path, 'dist'), { recursive: true });
  }), error => error === owner.signal.reason);
  await assert.rejects(readdir(dir), { code: 'ENOENT' });
});

test('the consumer fixture attempts every cleanup when closing Chrome fails', async () => {
  const owner = new AbortController();
  let finish, previewClosed = false;
  const { dir, open } = await consumerProject({ signal: owner.signal, after: fn => { finish = fn; } }, 'gotty-close-');
  await open(() => ({ close: () => { previewClosed = true; } }));
  const failure = new Error('Browser close failed');
  await open(() => ({ close: async () => { throw failure; } }));
  owner.abort();
  await assert.rejects(finish(), error => error instanceof AggregateError && error.errors[0] === failure);
  assert.equal(previewClosed, true);
  await assert.rejects(readdir(dir), { code: 'ENOENT' });
});

test('a clean consumer compiles the installed guides and public types', { timeout: 480_000 }, async t => {
  const guides = ['first-payment.ts', 'durable-payment.ts'];
  const { dir } = await consumerProject(t, 'gotty-types-', async (path, signal) => {
    await installConsumer(path, signal, { archive: process.env.GOTTY_SDK_TARBALL });
    signal.throwIfAborted();
    await copyFile(new URL('./consumer-types.ts', import.meta.url), join(path, 'consumer-types.ts'));
    for (const guide of guides) {
      signal.throwIfAborted();
      await copyFile(join(path, 'node_modules/@gotty/miden/guides', guide), join(path, guide));
    }
  });
  for (const [module, resolution] of [['esnext', 'bundler'], ['nodenext', 'nodenext']]) {
    await subtest(t, 'strict TypeScript with ' + resolution + ' resolution', { timeout: 210_000 }, async check => {
      await runNode([join(root, 'node_modules/typescript/bin/tsc'), '--noEmit', '--strict', '--exactOptionalPropertyTypes',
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
      const { stdout } = await runNode([...conditions, '--input-type=module', '--eval', `
        const { createSessionStore } = await import('#session-store');
        const store = await createSessionStore(() => {});
        try { console.log(import.meta.resolve('#session-store')); }
        finally { await store.remove(); }
      `], { cwd, signal: t.signal });
      assert.ok(stdout.trim().endsWith('/dist/miden/account/store-' + runtime + '.js'));
    }
  });
  const [installed, miden] = await Promise.all([readdir(join(dir, 'node_modules')), readdir(join(dir, 'node_modules/@miden-sdk'))]);
  t.signal.throwIfAborted();
  assert.ok(!installed.includes('@dynamic-labs-sdk'));
  assert.ok(!installed.includes('react'));
  assert.ok(!miden.includes('miden-wallet-adapter-base'));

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
  const { receipt, expected, ...claim } = await page.evaluate(address => window.claimOnDevice(address, { delayClose: true }), signer.address);
  assert.deepEqual(external, []);
  assert.equal(approvals, 1);
  assert.deepEqual(claim, {
    recovered: true, notes: 1, amount: 10_000n, balance: 10_000n, checkpoints: 2, beforeSignature: true, removed: true,
  });
  assert.deepEqual(receipt, expected);

  // Browser builds leave the kernel's message out, so only its numeric code identifies the missing fee.
  assert.deepEqual(await page.evaluate(address => window.claimOnDevice(address, { baseFee: 1 }), signer.address),
    { name: 'InsufficientBalanceError', code: 'insufficient_balance', reason: 'fee' });
  assert.equal(approvals, 1, 'An unaffordable claim must not open the wallet.');
});

test('connecting removes the private store a reload abandoned and leaves every other database alone', { timeout: 240_000 }, async t => {
  const { page, origin } = await launchConsumer(t, 'claim.js');
  const context = await page.context().browser().newContext();
  await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  const signer = privateKeyToAccount(generatePrivateKey());
  await context.exposeFunction('signForTest', data => signer.signTypedData(data));
  const ready = tab => tab.waitForFunction(() => typeof window.claimOnDevice === 'function');
  const leaveOpen = tab => tab.evaluate(address => window.claimOnDevice(address, { leaveOpen: true }), signer.address);
  // Cleanup runs in the background, so wait for the store it should remove before checking the rest.
  async function storesWithout(tab, removed) {
    for (const deadline = Date.now() + 10_000;;) {
      const names = await tab.evaluate(async () => (await indexedDB.databases()).map(db => db.name));
      if (!names.includes(removed)) return names.filter(name => name.startsWith('gotty-')).sort();
      assert.ok(Date.now() < deadline, 'The abandoned store ' + removed + ' is still on this device.');
      await delay(50, undefined, { signal: t.signal });
    }
  }

  const first = await context.newPage();
  await first.goto(origin);
  await ready(first);
  const abandoned = await leaveOpen(first);
  await first.reload();
  await ready(first);
  assert.deepEqual(await storesWithout(first), [abandoned], 'The reload must abandon a store for this test to mean anything.');

  const second = await context.newPage();
  await second.goto(origin);
  await ready(second);
  const live = await leaveOpen(second);
  assert.deepEqual(await storesWithout(second, abandoned), [live]);

  // Stores named by dev.5 and earlier have no lock, so one could still belong to an open tab.
  const kept = ['gotty-00000000-0000-4000-8000-000000000000', 'gotty-dapp-payments-v1', 'gotty-guardian-grants', 'gotty-session-notes'];
  const stale = 'gotty-session-00000000-0000-4000-8000-000000000000';
  await first.evaluate(names => Promise.all(names.map(name => new Promise((resolve, reject) => {
    const request = indexedDB.open(name);
    request.onsuccess = () => { request.result.close(); resolve(); };
    request.onerror = () => reject(request.error);
  }))), [...kept, stale]);
  const claim = await first.evaluate(address => window.claimOnDevice(address), signer.address);
  assert.equal(claim.removed, true);
  assert.deepEqual(await storesWithout(first, stale), [...kept, live].sort());
  assert.equal(await second.evaluate(async () => (await window.openSession.refresh()).notes.length), 1,
    'The session in the other tab must keep working.');

  // Safari frees the locks of a page it keeps for the Back button. Stealing the lock reproduces that here.
  await first.evaluate(name => navigator.locks.request(name, { steal: true }, () => {}), live);
  assert.deepEqual(await storesWithout(second, live), kept.sort());
  assert.match(await second.evaluate(() => window.openSession.signal.reason?.message), /ended when the browser suspended this page/,
    'A session must not outlive the lock that protects its store.');
});

test('the installed SDK changes Guardian with a local proof, then restores private notes in a new browser store', { timeout: 300_000 }, async t => {
  const { page, origin } = await launchConsumer(t, 'rotate.js');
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
  await page.waitForFunction(() => typeof window.rotateOnDevice === 'function');
  const change = await page.evaluate(address => window.rotateOnDevice(address), signer.address);
  assert.deepEqual(external, []);
  assert.equal(approvals, 2, 'One private claim and one Guardian change');
  assert.deepEqual(change, { sameAccount: true, recovered: true, registered: true, phases: ['before-signing', 'before-submission'],
    preserved: true, balance: 10_000n, nonce: 2n });
});
