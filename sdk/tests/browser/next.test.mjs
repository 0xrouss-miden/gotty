import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cp, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { preview } from 'vite';
import { installConsumer, launchChrome } from './consumer.mjs';

const sessionStores = page => page.evaluate(async () => (await indexedDB.databases()).map(db => db.name));

const dependencies = ['next@16.4.6', 'react@19.2.7', 'react-dom@19.2.7'];
for (const bundler of ['turbopack', 'webpack']) {
  test('Next.js App Router with ' + bundler + ' loads the packaged SDK', { timeout: 300_000 }, async t => {
    const dir = await mkdtemp(join(await realpath(tmpdir()), 'gotty-next-'));
    let browser, server;
    t.after(async () => {
      try { await browser?.close(); }
      finally {
        try { await server?.close(); }
        finally { await rm(dir, { recursive: true, force: true }); }
      }
    });
    await installConsumer(dir, t.signal, { archive: process.env.GOTTY_SDK_TARBALL, dependencies });
    await cp(new URL('./next/', import.meta.url), dir, { recursive: true });
    await promisify(execFile)(process.execPath, [join(dir, 'node_modules/next/dist/bin/next'), 'build', '--' + bundler], {
      cwd: dir, signal: t.signal, env: { ...process.env, NEXT_TELEMETRY_DISABLED: '1' },
    }).catch(error => { throw new Error([error.message, error.stdout, error.stderr].join('\n'), { cause: error }); });
    server = await preview({ root: dir, configFile: false, logLevel: 'error', build: { outDir: 'out' },
      preview: { host: '127.0.0.1', port: 0 } });
    const origin = new URL(server.resolvedUrls.local[0]).origin;
    browser = await launchChrome();
    for (const input of ['provider', 'signer']) {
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
        if (url.pathname === '/miden.node.v1.NodeService/GetBlockHeaderByNumber' && request.method() === 'POST') {
          opened = await sessionStores(page);
          return route.fulfill({ headers: { 'content-type': 'application/grpc-web+proto', 'grpc-status': '3' }, body: '' });
        }
        return route.continue();
      });
      for (const load of ['first load', 'reload', 'wallet startup']) {
        await t.test(input + ' on ' + load, async () => {
          try {
            if (load === 'first load') await page.goto(origin);
            else await page.reload();
            const start = load === 'wallet startup';
            await page.getByRole('button', { name: (start ? 'Start ' : 'Decline ') + input }).click({ timeout: 15_000 });
            await page.waitForFunction(() => document.querySelector('output')?.textContent.startsWith('{'), null, { timeout: 25_000 });
            const { message, ...result } = JSON.parse(await page.locator('output').innerText());
            assert.deepEqual(result, {
              input, prompts: ['Guardian Key Discovery'], retained: 0,
              ...(start ? { name: 'Error' } : { code: 'wallet_request_rejected', name: 'WalletRequestError' }),
            }, message);
            if (start) {
              assert.match(message, /Failed to ensure genesis in place: RPC error: .*get_block_header_by_number/);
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
      await context.close();
    }
  });
}
