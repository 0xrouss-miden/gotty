import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { privateKeyToAccount } from 'viem/accounts';
import { launchChrome, serveConsumer, subtest } from './consumer.mjs';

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
    server = await serveConsumer(dir, t.signal, { archive: process.env.GOTTY_SDK_TARBALL });
    t.signal.throwIfAborted();
    const origin = new URL(server.resolvedUrls.local[0]).origin;
    browser = await launchChrome();
    t.signal.throwIfAborted();
    const page = await browser.newPage();
    const writes = [];
    let transactionPrompts = 0;
    // Intercept the side effects even if the regression returns.
    await page.route(/guardian-testnet\.openzeppelin\.com\/delta\/proposal|tx-prover\.testnet\.miden\.io|\/SubmitProven(?:Transaction|Tx)\b/, async route => {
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

    await subtest(t, 'declining disclosure sends no private proposal to Guardian', async () => {
      await assert.rejects(page.evaluate(to => window.fixture.preparePrivate(to, false), recipient), /Permission is required/);
      assert.deepEqual(writes, []);
    });
    await subtest(t, 'failed saves preserve the original file and never open the wallet', async () => {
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
