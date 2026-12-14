import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { browserFixture } from './browserFixture.mjs';

const word = n => '0x' + n.toString(16).padStart(64, '0');
const accountId = '0x' + '2'.repeat(30);
const wallet = '0x' + '1'.repeat(40);
const identity = { version: 1, network: 'testnet', accountId, guardianCommitment: word(1), nonce: 3, proposalId: word(2),
  txId: word(3), prevCommitment: word(4), newCommitment: word(5), boundBlock: 100, boundBlockCommitment: word(6),
  approvalExpiresAt: 160, candidateTimestamp: '2026-12-03T01:02:03Z' };
const operation = { version: 1, network: 'testnet', accountId, guardianCommitment: identity.guardianCommitment, nonce: 3,
  proposalId: identity.proposalId, scanFrom: 95, txId: identity.txId, txExpiresAt: 160, approvalExpiresAt: 160 };
const originalWallet = { wallet, accountId, identity };
const replacementWallet = { ...originalWallet, wallet: '0x' + '7'.repeat(40) };
const requestedAt = '2026-12-03T01:02:04Z';
const owner = page => page.getByRole('button', { name: 'Request abandonment with owner wallet' });
const check = page => page.getByRole('button', { name: 'Check candidate status' });
const status = (page, text) => page.getByRole('status').filter({ hasText: text }).waitFor();
const openFile = (page, object) => page.getByLabel('Operation handle or candidate checkpoint').setInputFiles({
  name: 'recovery.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(object)),
});

async function inspect(page) {
  await openFile(page, operation);
  await page.getByRole('button', { name: 'Inspect candidate', exact: true }).click();
  await owner(page).waitFor();
}

async function acceptRisk(page) {
  const consent = page.getByRole('checkbox', { name: /retain or discard dependent operations/ });
  assert.equal(await consent.isChecked(), false);
  assert.equal(await owner(page).isDisabled(), true);
  await consent.check();
  assert.equal(await owner(page).isEnabled(), true);
}

async function download(page, name = 'Download candidate checkpoint') {
  const next = page.waitForEvent('download');
  await page.getByRole('link', { name, exact: true }).click();
  return JSON.parse(await readFile(await (await next).path(), 'utf8'));
}

async function upgradeDatabases(page) {
  await page.evaluate(async () => {
    for (const db of await indexedDB.databases()) {
      await new Promise((resolve, reject) => {
        const open = indexedDB.open(db.name, db.version + 1);
        open.onsuccess = () => { open.result.close(); resolve(); };
        open.onerror = () => reject(open.error);
      });
    }
  });
}

test('owner candidate recovery in Chromium', async t => {
  const { browser, origin } = await browserFixture(t, 'candidateRecovery.fixture.jsx');
  async function mountOriginal(page) {
    await page.waitForFunction(() => typeof window.mountCandidate === 'function');
    await page.evaluate(config => window.mountCandidate(config), originalWallet);
    await page.getByText('Recover an expired Guardian candidate').click();
  }
  async function openPage(context) {
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    await page.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.origin !== new URL(origin).origin) return route.abort();
      if (url.pathname !== '/delta/candidate/abandon') return route.continue();
      const reply = await page.evaluate(() => { window.candidate.posts++; return window.candidate.reply; });
      if (reply === 'unknown') return route.abort();
      return route.fulfill({ status: 202, json: { account_id: accountId, nonce: identity.nonce, commitment: identity.newCommitment,
        state: 'pending', abandon_requested_at: requestedAt } });
    });
    await page.goto(origin);
    await mountOriginal(page);
    return page;
  }
  async function profile(test) {
    const context = await browser.newContext();
    test.after(() => context.close());
    return context;
  }

  await t.test('commits before the owner prompt, fences simultaneous reviews, and follows a portable checkpoint', async test => {
    const context = await profile(test);
    const [first, second] = await Promise.all([openPage(context), openPage(context)]);
    await second.evaluate(() => { window.candidate.acceptsSubmissions = false; });
    await Promise.all([inspect(first), inspect(second)]);
    await first.getByText('One candidate. Guardian was accepting additional submissions.').waitFor();
    await second.getByText('One candidate. Guardian was closed to additional submissions.').waitFor();
    await first.getByText(/Another device could add a dependent operation/).waitFor();
    await Promise.all([acceptRisk(first), acceptRisk(second)]);
    assert.equal(await first.evaluate(() => window.candidate.requests), 0);
    await first.evaluate(() => Object.assign(window.candidate, { hold: 'owner', reply: 'unknown' }));
    await owner(first).evaluate(button => { button.click(); button.click(); });
    await first.waitForFunction(() => window.candidate.ownerPrompts === 1);

    // A fresh tab can already recover the prepared checkpoint while the first owner prompt is unresolved.
    const reader = await openPage(context);
    const saved = reader.getByLabel('Saved candidate checkpoint');
    await saved.selectOption({ index: 1 });
    assert.deepEqual(await download(reader), { ...identity, phase: 'prepared' });
    await owner(second).click();
    await second.getByRole('alert').filter({ hasText: /changed in another tab/ }).waitFor();
    assert.equal(await second.evaluate(() => window.candidate.ownerPrompts), 0);

    await first.evaluate(() => window.candidate.release());
    await status(first, /acknowledgement is unknown/);
    assert.deepEqual(await download(first, 'Download original operation handle'), operation);
    await check(first).click();
    await status(first, /receipt of the request is unconfirmed/);
    assert.equal(await owner(first).count(), 0);
    assert.equal(await first.evaluate(() => window.candidate.requests), 1);
    await first.getByRole('button', { name: 'Review candidate for a new request' }).click();
    await owner(first).waitFor();
    await acceptRisk(first);
    await first.evaluate(() => Object.assign(window.candidate, { hold: undefined, reply: 'acknowledged' }));
    await owner(first).click();
    await status(first, /acknowledged the request/);
    await check(first).click();
    await status(first, /during quarantine/);
    assert.equal(await first.evaluate(() => window.candidate.ownerPrompts), 2);

    const portable = await download(first);
    assert.equal(portable.phase, 'acknowledged');
    assert.equal('acceptDependentOperationRisk' in portable || 'acceptsSubmissions' in portable, false);
    const remote = await openPage(await profile(test));
    await openFile(remote, portable);
    await check(remote).waitFor();
    assert.equal(await remote.getByRole('checkbox').count(), 0);
    assert.equal(await remote.getByRole('status').filter({ hasText: /acknowledged|quarantine/ }).count(), 0);
    assert.equal(await owner(remote).count(), 0);
    await check(remote).click();
    await status(remote, /receipt of the request is unconfirmed/);

    const receipt = { proposalId: identity.proposalId, txId: identity.txId, block: 145 };
    for (const [outcome, expected] of [
      [{ status: 'replaced' }, /different transaction landed at this nonce/],
      [{ status: 'retained' }, /inclusion on Miden remains uncertain/i],
      [{ status: 'inconclusive', reason: 'Missing block evidence.' }, /Missing block evidence/],
      [{ status: 'abandoned' }, /abandonment of this exact candidate/],
      [{ status: 'landed', receipt }, /landed in block 145/],
    ]) {
      await remote.evaluate(result => { window.candidate.outcome = result; }, outcome);
      await check(remote).click();
      await status(remote, expected);
    }
    assert.equal(await remote.getByRole('link', { name: 'View transaction receipt' }).getAttribute('href'), 'https://testnet.midenscan.com/tx/' + identity.txId);
    await remote.evaluate(receipt => { window.candidate.outcome = { status: 'landed', receipt }; }, { ...receipt, txId: word(99) });
    await check(remote).click();
    await remote.getByRole('alert').filter({ hasText: /receipt could not be matched/ }).waitFor();
    assert.equal(await remote.getByRole('link', { name: 'View transaction receipt' }).count(), 0);
    assert.equal(await remote.evaluate(() => window.candidate.requests), 0);
  });

  await t.test('storage failures before and after acknowledgement preserve the available recovery path', async test => {
    const before = await openPage(await profile(test));
    await inspect(before);
    await acceptRisk(before);
    await upgradeDatabases(before);
    await owner(before).click();
    await before.getByRole('alert').waitFor();
    assert.equal(await before.evaluate(() => window.candidate.ownerPrompts), 0);
    assert.equal(await owner(before).count(), 0);

    const after = await openPage(await profile(test));
    await inspect(after);
    await acceptRisk(after);
    await after.evaluate(() => { window.candidate.hold = 'owner'; });
    await owner(after).click();
    await after.waitForFunction(() => window.candidate.ownerPrompts === 1);
    await upgradeDatabases(after);
    await after.evaluate(() => window.candidate.release());
    await status(after, /could not save the acknowledgement/);
    assert.equal((await download(after)).phase, 'acknowledged');
    await check(after).click();
    await status(after, /during quarantine/);
    await after.evaluate(nonce => window.selectJournalOperation(undefined, nonce), identity.nonce);
    await status(after, /Check the candidate again/);
    assert.equal(await after.getByText(/during quarantine/).count(), 0);
    await status(after, /could not save the acknowledgement/);
    assert.equal((await download(after)).phase, 'acknowledged');
    await after.evaluate(() => { window.candidate.outcome = { status: 'replaced' }; });
    await check(after).click();
    await status(after, /replaced the selected proposal/);
    assert.equal(await after.evaluate(() => window.candidate.ownerPrompts), 1);
  });

  for (const timing of ['before acknowledgement write', 'during acknowledgement write', 'during prepared write']) {
    await t.test('switching wallets ' + timing, async test => {
      const page = await openPage(await profile(test));
      await inspect(page);
      await acceptRisk(page);
      const phase = timing === 'during prepared write' ? 'prepared' : 'acknowledged';
      await page.evaluate(({ timing, phase, replacementWallet }) => {
        window.originalCandidate = window.candidate;
        if (timing === 'before acknowledgement write') {
          window.candidate.hold = 'acknowledgement';
          return;
        }
        // Switch after the real IndexedDB put succeeds but before its transaction commits.
        const put = IDBObjectStore.prototype.put;
        IDBObjectStore.prototype.put = function (value, ...args) {
          const request = put.call(this, value, ...args);
          if (value?.checkpoint?.phase === phase) {
            IDBObjectStore.prototype.put = put;
            request.addEventListener('success', () => window.mountCandidate(replacementWallet), { once: true });
          }
          return request;
        };
      }, { timing, phase, replacementWallet });
      await owner(page).click();
      if (timing === 'before acknowledgement write') {
        await page.waitForFunction(() => typeof window.originalCandidate.release === 'function');
        await page.evaluate(config => { window.mountCandidate(config); window.originalCandidate.release(); }, replacementWallet);
      }
      await page.waitForFunction(phase => window.candidate !== window.originalCandidate && window.originalCandidate.settledWrite === phase, phase);
      const signed = phase === 'acknowledged' ? 1 : 0;
      assert.deepEqual(await page.evaluate(() => [window.originalCandidate.ownerPrompts, window.originalCandidate.posts]), [signed, signed]);
      assert.equal(await page.getByLabel('Saved candidate checkpoint').count(), 0);
      assert.equal(await page.getByText('Selected proposal').count(), 0);
      assert.equal(await owner(page).count(), 0);
      assert.equal(await page.evaluate(() => window.candidate.inspections + window.candidate.requests + window.candidate.ownerPrompts +
        window.candidate.posts + window.candidate.follows), 0);

      await page.reload();
      await mountOriginal(page);
      if (phase === 'acknowledged') {
        await page.getByLabel('Saved candidate checkpoint').selectOption({ index: 1 });
        assert.deepEqual(await download(page), { ...identity, phase, guardianState: 'pending', abandonRequestedAt: requestedAt });
        assert.equal(await page.evaluate(() => window.candidate.inspections + window.candidate.follows), 0);
      } else {
        // Inspecting the original still offers its first request when the prepared transaction was cancelled.
        await inspect(page);
        assert.equal(await page.getByLabel('Saved candidate checkpoint').count(), 0);
      }
      assert.equal(await page.evaluate(() => window.candidate.requests + window.candidate.ownerPrompts + window.candidate.posts), 0);
    });
  }

  await t.test('a late acknowledgement cannot replace a newer attempt made in another tab', async test => {
    const context = await profile(test), first = await openPage(context);
    await inspect(first);
    await acceptRisk(first);
    await first.evaluate(() => { window.candidate.hold = 'acknowledgement'; });
    await owner(first).click();
    await first.waitForFunction(() => typeof window.candidate.release === 'function');
    await first.evaluate(config => { window.originalCandidate = window.candidate; window.mountCandidate(config); }, replacementWallet);

    const retry = await openPage(context);
    await openFile(retry, operation);
    await retry.getByRole('button', { name: 'Inspect candidate', exact: true }).click();
    await check(retry).click();
    await status(retry, /receipt of the request is unconfirmed/);
    await retry.getByRole('button', { name: 'Review candidate for a new request' }).click();
    await acceptRisk(retry);
    await retry.evaluate(() => { window.candidate.reply = 'declined'; });
    await owner(retry).click();
    await retry.getByRole('alert').filter({ hasText: /owner declined/ }).waitFor();
    await first.evaluate(() => window.originalCandidate.release());
    await first.waitForFunction(() => window.originalCandidate.settledWrite === 'acknowledged');

    await retry.reload();
    await mountOriginal(retry);
    await retry.getByLabel('Saved candidate checkpoint').selectOption({ index: 1 });
    assert.deepEqual(await download(retry), { ...identity, phase: 'prepared' });
  });

  await t.test('a late inspection cannot authorize the next wallet session', async test => {
    const page = await openPage(await profile(test));
    await page.getByText('Recover an expired Guardian candidate').click();
    await page.evaluate(handle => {
      window.candidate.hold = 'inspection';
      window.selectJournalOperation(handle);
    }, operation);
    await page.getByRole('button', { name: 'Inspect candidate', exact: true }).click();
    await page.waitForFunction(() => typeof window.candidate.release === 'function');
    await page.evaluate(config => {
      const previous = window.candidate;
      window.mountCandidate(config);
      previous.release();
    }, { wallet: '0x' + '7'.repeat(40), accountId: '0x' + '8'.repeat(30), identity });
    await openFile(page, operation);
    await page.getByRole('alert').filter({ hasText: /for this Miden account/ }).waitFor();
    assert.equal(await owner(page).count(), 0);
    assert.equal(await page.evaluate(() => window.candidate.inspections + window.candidate.requests), 0);
  });

  await t.test('a declined retry preserves its own prepared checkpoint and the earlier Guardian acknowledgement', async test => {
    const context = await profile(test), first = await openPage(context);
    await inspect(first);
    await acceptRisk(first);
    await owner(first).click();
    await status(first, /acknowledged the request/);
    const acknowledged = await download(first);
    assert.deepEqual(acknowledged, {
      ...identity, phase: 'acknowledged', guardianState: 'pending', abandonRequestedAt: '2026-12-03T01:02:04Z',
    });

    const retry = await openPage(context);
    await openFile(retry, operation);
    await retry.getByRole('button', { name: 'Inspect candidate', exact: true }).click();
    await check(retry).click();
    await status(retry, /receipt of the request is unconfirmed/);
    assert.equal(await retry.evaluate(() => window.candidate.ownerPrompts), 0);
    await retry.getByRole('button', { name: 'Review candidate for a new request' }).click();
    await acceptRisk(retry);
    await retry.evaluate(() => Object.assign(window.candidate, { hold: 'owner', reply: 'declined' }));
    await owner(retry).click();
    await retry.waitForFunction(() => window.candidate.ownerPrompts === 1);

    const reader = await openPage(context);
    await reader.getByLabel('Saved candidate checkpoint').selectOption({ index: 1 });
    assert.deepEqual(await download(reader), { ...identity, phase: 'prepared' });
    await retry.evaluate(() => window.candidate.release());
    await retry.getByRole('alert').filter({ hasText: /owner declined/ }).waitFor();
    await check(reader).click();
    await status(reader, /receipt of the request is unconfirmed/);
    await reader.getByText(acknowledged.abandonRequestedAt, { exact: true }).waitFor();
    assert.deepEqual(await download(reader, 'Download previous acknowledgement'), acknowledged);
    assert.equal(await reader.evaluate(() => window.candidate.ownerPrompts), 0);

    await reader.evaluate(config => window.mountCandidate(config), { wallet: '0x' + '7'.repeat(40), accountId, identity });
    await openFile(reader, acknowledged);
    await check(reader).click();
    await status(reader, /receipt of the request is unconfirmed/);
    assert.equal(await reader.getByRole('link', { name: 'Download previous acknowledgement' }).count(), 0);
    await inspect(reader);
    assert.equal(await reader.getByLabel('Saved candidate checkpoint').count(), 0);
    assert.equal(await reader.evaluate(() => window.candidate.ownerPrompts), 0);
  });
});
