import assert from 'node:assert/strict';
import { cp } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { preview } from 'vite';
import { consumerProject, installConsumer, launchChrome, runNode, subtest } from './consumer.mjs';

const sessionStores = page => page.evaluate(async () => (await indexedDB.databases()).map(db => db.name));
const genesis = '/miden.node.v1.NodeService/GetBlockHeaderByNumber';
const rejectGenesis = route => route.fulfill({ headers: { 'content-type': 'application/grpc-web+proto', 'grpc-status': '3' }, body: '' });
const rpcFailure = /Failed to ensure genesis in place: RPC error: .*get_block_header_by_number/;

async function openWallet(page, input, start) {
  await page.getByRole('button', { name: (start ? 'Start ' : 'Decline ') + input }).click({ timeout: 15_000 });
  await page.waitForFunction(() => document.querySelector('output')?.textContent.startsWith('{'), null, { timeout: 25_000 });
  return JSON.parse(await page.locator('output').innerText());
}

async function testBlockedCleanup(page) {
  const holder = await page.context().newPage();
  await holder.goto(page.url());
  // Pause the real client at genesis, after the store opens and before the RPC fixture makes startup fail.
  async function inspectStartup(inspect) {
    let inspected;
    await page.route(new URL(genesis, page.url()).href, async route => {
      inspected = sessionStores(page).then(inspect);
      try { await inspected; } catch { /* Surface assertion failures in the test after releasing the route. */ }
      await rejectGenesis(route);
    }, { times: 1 });
    await page.reload();
    const result = await openWallet(page, 'provider', true);
    assert.ok(inspected, 'The client did not reach genesis');
    await inspected;
    return result;
  }
  try {
    let first;
    const failure = await inspectStartup(async stores => {
      assert.equal(stores.length, 1);
      first = stores[0];
      assert.match(first, /^gotty-session-/);
      await holder.evaluate(name => new Promise((resolve, reject) => {
        const request = indexedDB.open(name);
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          window.heldStore = request.result;
          window.heldStore.onversionchange = () => {
            window.blockedAt = performance.now();
            window.lockHeld = navigator.locks.query().then(({ held }) => held.some(lock => lock.name === name));
          };
          resolve();
        };
      }), first);
    });
    assert.equal(failure.name, 'AggregateError');
    assert.deepEqual(failure.failures, ['Error', 'InvalidStateError']);
    assert.match(failure.cause, rpcFailure);
    assert.equal(failure.retained, 0);
    const { blocked, locked } = await holder.evaluate(async () => ({
      blocked: performance.now() - window.blockedAt, locked: await window.lockHeld,
    }));
    assert.equal(locked, true);
    assert.ok(blocked >= 4_900, 'Cleanup should wait for the five-second blocked deletion deadline');
    await page.waitForFunction(async name => !(await navigator.locks.query()).held.some(lock => lock.name === name), first);

    // Keep the old connection open across a reload. Only the abandoned store should disappear when it closes.
    const next = await inspectStartup(async stores => {
      assert.equal(stores.length, 2);
      assert.ok(stores.includes(first));
      const current = stores.find(name => name !== first);
      assert.match(current, /^gotty-session-/);
      await holder.waitForFunction(() => performance.now() - window.blockedAt > 5_000);
      const heldMs = await holder.evaluate(() => {
        window.heldStore.close();
        return performance.now() - window.blockedAt;
      });
      assert.ok(heldMs > 5_000, 'The previous database remained open past the deadline and through the next startup');
      await page.waitForFunction(async name => {
        const databases = await indexedDB.databases();
        return databases.length === 1 && databases[0].name === name;
      }, current);
      assert.ok(await page.evaluate(async name => (await navigator.locks.query()).held.some(lock => lock.name === name), current));
    });
    assert.equal(next.name, 'Error');
    assert.match(next.message, rpcFailure);
    assert.equal(next.retained, 0);
    assert.deepEqual(await sessionStores(page), []);
  } finally { await holder.close(); }
}

const dependencies = ['next@16.4.6', 'react@19.2.7', 'react-dom@19.2.7'];
for (const bundler of ['turbopack', 'webpack']) {
  test('Next.js App Router with ' + bundler + ' loads the packaged SDK', { timeout: 300_000 }, async t => {
    const { dir, open } = await consumerProject(t, 'gotty-next-', async (path, signal) => {
      await installConsumer(path, signal, { archive: process.env.GOTTY_SDK_TARBALL, dependencies });
      signal.throwIfAborted();
      await cp(new URL('./next/', import.meta.url), path, { recursive: true });
      await runNode([join(path, 'node_modules/next/dist/bin/next'), 'build', '--' + bundler], {
        cwd: path, signal, env: { ...process.env, NEXT_TELEMETRY_DISABLED: '1' },
      }).catch(error => { throw new Error([error.message, error.stdout, error.stderr].join('\n'), { cause: error }); });
    });
    const server = await open(() => preview({ root: dir, configFile: false, logLevel: 'error', build: { outDir: 'out' },
      preview: { host: '127.0.0.1', port: 0 } }));
    const origin = new URL(server.resolvedUrls.local[0]).origin;
    const browser = await open(launchChrome);
    for (const input of ['provider', 'signer']) {
      t.signal.throwIfAborted();
      const context = await browser.newContext();
      const page = await context.newPage();
      const faults = [];
      const signer = privateKeyToAccount(generatePrivateKey());
      await page.addInitScript(address => { window.walletAddress = address; }, signer.address);
      await page.exposeFunction('signDiscovery', data => {
        assert.equal(data.domain.name, 'Guardian Key Discovery');
        assert.equal(data.primaryType, 'GuardianKeyDiscovery');
        return signer.signTypedData(data);
      });
      let opened;
      page.on('console', message => { if (message.type() === 'error') faults.push(message.text()); });
      page.on('pageerror', error => faults.push(error.message));
      await context.route('**/*', async route => {
        const request = route.request();
        const url = new URL(request.url());
        if (url.origin !== origin) {
          faults.push(url.origin);
          return route.abort();
        }
        // Fail the real WASM client's first genesis read after it opens its store.
        if (url.pathname === genesis && request.method() === 'POST') {
          opened = await sessionStores(page);
          return rejectGenesis(route);
        }
        return route.continue();
      });
      for (const load of ['first load', 'reload', 'wallet startup']) {
        await subtest(t, input + ' on ' + load, async () => {
          try {
            if (load === 'first load') await page.goto(origin);
            else await page.reload();
            const start = load === 'wallet startup';
            const { message, ...result } = await openWallet(page, input, start);
            assert.deepEqual(result, {
              input, prompts: ['Guardian Key Discovery'], retained: 0,
              ...(start ? { name: 'Error' } : { code: 'wallet_request_rejected', name: 'WalletRequestError' }),
            }, message);
            if (start) {
              assert.match(message, rpcFailure);
              assert.equal(opened?.length, 1);
              assert.match(opened[0], /^gotty-/);
            } else {
              assert.equal(opened, undefined);
            }
            assert.deepEqual(await sessionStores(page), []);
          } catch (error) {
            throw new Error([error.message, ...faults].join('\n'), { cause: error });
          }
          assert.deepEqual(faults, [], 'Unexpected Next.js browser errors or external requests');
        });
      }
      if (input === 'provider') {
        await subtest(t, 'a blocked deletion times out, a new session opens and both stores are cleaned up', { timeout: 45_000 }, async () => {
          await testBlockedCleanup(page);
          assert.deepEqual(faults, [], 'Unexpected Next.js browser errors or external requests');
        });
      }
      await context.close();
    }
  });
}
