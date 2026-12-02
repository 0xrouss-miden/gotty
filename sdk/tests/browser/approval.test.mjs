import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { copyFile, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { chromium } from 'playwright-core';
import { build, preview } from 'vite';
import { privateKeyToAccount } from 'viem/accounts';

const exec = promisify(execFile);
const root = fileURLToPath(new URL('../../../', import.meta.url));

async function serveConsumer(dir, signal) {
  const { version } = JSON.parse(await readFile(join(root, 'sdk/package.json'), 'utf8'));
  const npm = process.env.npm_execpath;
  if (!npm) throw new Error('Run this check with npm run test:browser.');
  await exec(process.execPath, [npm, 'pack', '--workspace', './sdk', '--pack-destination', dir], { cwd: root, signal });
  await writeFile(join(dir, 'package.json'), JSON.stringify({ private: true, type: 'module' }));
  await exec(process.execPath, [npm, 'install', '--ignore-scripts', '--no-audit', '--no-fund',
    '--prefer-offline', `./gotty-miden-${version}.tgz`], { cwd: dir, signal });
  await copyFile(new URL('./consumer-types.ts', import.meta.url), join(dir, 'consumer-types.ts'));
  await exec(process.execPath, [join(root, 'node_modules/typescript/bin/tsc'), '--noEmit', '--strict',
    '--skipLibCheck', 'false', '--module', 'esnext', '--moduleResolution', 'bundler', '--target', 'es2022',
    '--lib', 'ESNext,DOM,DOM.Iterable', 'consumer-types.ts'], { cwd: dir, signal });
  await writeFile(join(dir, 'index.html'), '<!doctype html><script type="module" src="/wallet.js"></script>');
  await copyFile(new URL('./wallet.js', import.meta.url), join(dir, 'wallet.js'));
  await build({ root: dir, configFile: false, logLevel: 'error', worker: { format: 'es' },
    resolve: { dedupe: ['@miden-sdk/miden-sdk'] }, build: { target: 'esnext' } });
  return preview({ root: dir, configFile: false, logLevel: 'error', preview: { host: '127.0.0.1', port: 0 } });
}

test('public cancellation and failed private delivery stop wallet approval', { timeout: 240_000 }, async t => {
  const key = process.env.GOTTY_TESTNET_SIGNER_KEY;
  const accountId = process.env.GOTTY_TESTNET_ACCOUNT_ID;
  const recipient = process.env.GOTTY_TESTNET_RECIPIENT;
  if (!key || !accountId || !recipient) throw new Error('Set the three GOTTY_TESTNET fixture variables listed in README.md.');
  delete process.env.GOTTY_TESTNET_SIGNER_KEY;
  let signer;
  try { signer = privateKeyToAccount(key); }
  catch { throw new Error('GOTTY_TESTNET_SIGNER_KEY must be a valid test signer private key.'); }
  const dir = await mkdtemp(join(await realpath(tmpdir()), 'gotty-browser-'));
  let browser, server;
  const stop = () => { void browser?.close().catch(() => undefined); };
  t.signal.addEventListener('abort', stop, { once: true });
  try {
    server = await serveConsumer(dir, t.signal);
    t.signal.throwIfAborted();
    const origin = new URL(server.resolvedUrls.local[0]).origin;
    browser = await chromium.launch(process.env.GOTTY_CHROME_PATH ? { executablePath: process.env.GOTTY_CHROME_PATH } : { channel: 'chrome' });
    const page = await browser.newPage();
    const writes = [];
    let transactionPrompts = 0;
    // Intercept the side effects even if the regression returns.
    await page.route(/guardian-testnet\.openzeppelin\.com\/delta\/proposal|tx-prover\.testnet\.miden\.io|\/SubmitProvenTx\b/, async route => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      // A new proposal can carry the wallet approval in the initial POST.
      if (request.method() === 'OPTIONS' || (path.startsWith('/delta/proposal') && request.method() === 'GET')) return route.continue();
      writes.push(`${request.method()} ${new URL(request.url()).pathname}`);
      await route.abort();
    });
    const prompt = Promise.withResolvers();
    const answer = Promise.withResolvers();
    let reviewedId;
    let allowApproval = false;
    await page.exposeBinding('signForTest', async ({ frame }, data) => {
      assert.equal(new URL(frame.url()).origin, origin);
      if (data.primaryType === 'MidenTransaction') {
        assert.ok(allowApproval, 'No wallet approval before the app persists the operation');
        transactionPrompts++;
        assert.ok(reviewedId);
        assert.equal(data.message.txSummaryHash.toLowerCase(), reviewedId.toLowerCase());
        prompt.resolve();
        await answer.promise;
      } else {
        assert.ok(['Guardian Request', 'Guardian Lookup', 'Guardian Key Discovery', 'Guardian Session'].includes(data.domain.name));
      }
      return signer.signTypedData(data);
    });
    await page.goto(origin);
    await page.waitForFunction(() => Boolean(window.fixture));
    reviewedId = await page.evaluate(([address, id, to]) => window.fixture.prepare(address, id, to), [signer.address, accountId, recipient]);
    const saveFailure = await page.evaluate(() => window.fixture.approve().then(() => 'approved', error => error.message));
    assert.equal(saveFailure, 'Journal is unavailable');
    allowApproval = true;
    await page.evaluate(() => window.fixture.enableJournal());
    const result = page.evaluate(() => window.fixture.approve().then(() => 'approved', error => error.name));
    await Promise.race([prompt.promise, result.then(value => { throw new Error(`Authorization ended before the wallet prompt: ${value}`); })]);
    const journal = await page.evaluate(() => JSON.parse(sessionStorage.getItem('test-operation')));
    assert.equal(journal.proposalId, reviewedId);
    assert.equal(journal.accountId, accountId);
    assert.equal(journal.txId, undefined);
    await page.evaluate(() => window.fixture.cancel());
    answer.resolve();
    assert.equal(await result, 'AbortError');
    assert.equal(await page.evaluate(() => window.fixture.refresh()), false);
    assert.deepEqual(writes, []);
    reviewedId = undefined;

    await t.test('declining disclosure sends no private proposal to Guardian', async () => {
      await assert.rejects(page.evaluate(to => window.fixture.preparePrivate(to, false), recipient), /Permission is required/);
      assert.deepEqual(writes, []);
    });
    await t.test('failed saves preserve the original file and never open the wallet', async () => {
      const before = transactionPrompts;
      const reviewed = await page.evaluate(to => window.fixture.preparePrivate(to, true), recipient);
      for (let attempt = 0; attempt < 2; attempt++) {
        await assert.rejects(page.evaluate(() => window.fixture.approve()), /Fixture storage unavailable/);
      }
      const saved = await page.evaluate(() => window.fixture.saveAttempts());
      assert.equal(saved.length, 2);
      assert.ok(saved[0].size > 0);
      assert.equal(saved[0].proposalId, reviewed.proposalId);
      assert.equal(saved[0].noteId, reviewed.noteId);
      assert.deepEqual(saved[0], saved[1]);
      assert.equal(transactionPrompts, before);
      assert.deepEqual(writes, []);
    });
    await page.evaluate(() => window.fixture.close());
  } finally {
    t.signal.removeEventListener('abort', stop);
    await browser?.close();
    await server?.close();
    await rm(dir, { recursive: true, force: true });
  }
});
