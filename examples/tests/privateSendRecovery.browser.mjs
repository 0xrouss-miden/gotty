import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { build, preview } from 'vite';

const wallet = '0x' + '1'.repeat(40);
const sender = '0x' + '2'.repeat(30);
const recipient = '0x' + '3'.repeat(30);
const feeIssuer = '0x' + '4'.repeat(30);
const word = n => '0x' + n.toString(16).padStart(64, '0');
const kinds = ['fungible', 'non-fungible'];

function backup(kind, nonce) {
  const operation = { version: 1, network: 'testnet', accountId: sender, guardianCommitment: word(1),
    proposalId: word(nonce), nonce, scanFrom: 100, txId: word(nonce + 10), txExpiresAt: 160 };
  const terms = kind === 'fungible' ? { assets: [{ faucetId: feeIssuer, amount: '100' }] }
    : { asset: { issuerId: '0x' + '5'.repeat(30), vaultKey: word(30), value: word(31) } };
  return { format: `gotty-private-${kind}-send-v1`, operation, file: {
    proposalId: operation.proposalId, senderId: sender, recipientId: recipient, noteId: word(nonce + 20),
    ...terms, bytes: Buffer.from([nonce, 0, 17]).toString('base64'),
  } };
}

const backups = [backup('fungible', 2), backup('non-fungible', 3)];
const receipts = Object.fromEntries(backups.map(({ operation, file }) =>
  [operation.proposalId, { txId: operation.txId, noteId: file.noteId, block: 125 }]));

// A database created at version 2 makes the wallet's real version-1 open fail with VersionError.
async function installStores({ records, wallet, unavailable }) {
  function finished(request) {
    return new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }
  for (const { kind, backup } of records) {
    const name = `gotty-example-private-${kind}-sends-testnet`;
    await finished(indexedDB.deleteDatabase(name));
    const open = indexedDB.open(name, unavailable.includes(kind) ? 2 : 1);
    open.onupgradeneeded = () => {
      const store = open.result.createObjectStore('sends', { keyPath: ['wallet', 'operation.accountId', 'operation.proposalId'] });
      store.createIndex('byAccount', ['wallet', 'operation.accountId']);
    };
    const db = await finished(open);
    const file = { ...backup.file, bytes: Uint8Array.from(atob(backup.file.bytes), c => c.charCodeAt(0)) };
    if (file.assets) file.assets = file.assets.map(asset => ({ ...asset, amount: BigInt(asset.amount) }));
    const tx = db.transaction('sends', 'readwrite');
    tx.objectStore('sends').put({ wallet, operation: backup.operation, file });
    await new Promise((resolve, reject) => { tx.oncomplete = resolve; tx.onabort = () => reject(tx.error); });
    db.close();
  }
}

async function deliver(page, original) {
  await page.getByRole('button', { name: 'Check funding receipt' }).click();
  await page.getByLabel('Confirm recipient Miden address').fill(recipient);
  const pending = page.waitForEvent('download');
  await page.getByRole('link', { name: 'Download private note for recipient' }).click();
  const download = await pending;
  assert.deepEqual(await readFile(await download.path()), Buffer.from(original.file.bytes, 'base64'));
}

async function openBackup(page, original) {
  await page.getByLabel('Private sender backup from another device').setInputFiles({
    name: 'sender.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(original)),
  });
}

test('private sender backup recovery in Chromium', async t => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const outDir = await mkdtemp(join(tmpdir(), 'gotty-sender-recovery-'));
  t.after(() => rm(outDir, { recursive: true, force: true }));
  await build({ root, configFile: false, logLevel: 'silent', worker: { format: 'es' }, build: { outDir, target: 'esnext',
    rollupOptions: { input: join(root, 'tests/privateSendRecovery.fixture.jsx'), output: { entryFileNames: 'recovery.js' } } } });
  await writeFile(join(outDir, 'index.html'), '<main id="root"></main><script type="module" src="/recovery.js"></script>');
  const app = await preview({ root, configFile: false, logLevel: 'silent', build: { outDir }, preview: { host: '127.0.0.1', port: 0 } });
  t.after(() => app.close());
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());

  const records = kinds.map((kind, i) => ({ kind, backup: backups[i] }));
  async function openRecovery(test, unavailable) {
    const page = await browser.newPage();
    test.after(() => page.context().close());
    page.setDefaultTimeout(5000);
    await page.goto(app.resolvedUrls.local[0]);
    await page.waitForFunction(() => typeof window.mountRecovery === 'function');
    await page.evaluate(installStores, { records, wallet, unavailable });
    await page.evaluate(args => window.mountRecovery(args), { wallet, sender, feeIssuer, receipts });
    await page.getByText('Recover or deliver a private note').click();
    return page;
  }

  for (const unavailable of [[kinds[0]], [kinds[1]], kinds]) {
    await t.test(`delivers through a ${unavailable.join(' and ')} store failure and recovers on retry`, async test => {
      const page = await openRecovery(test, unavailable);
      const choices = page.getByLabel('Saved send').locator('option');
      const readable = records.filter(({ kind }) => !unavailable.includes(kind));
      if (readable.length) {
        await choices.first().waitFor({ state: 'attached' });
        assert.deepEqual(await choices.evaluateAll(options => options.map(o => o.value)), [readable[0].backup.operation.proposalId]);
        await deliver(page, readable[0].backup);
      } else {
        assert.equal(await choices.count(), 0);
        for (const original of backups) {
          await openBackup(page, original);
          await deliver(page, original);
        }
        await page.getByRole('button', { name: 'Close imported backup' }).click();
      }
      const status = page.getByRole('status').filter({ hasText: /saved .*unavailable/i });
      await status.waitFor();
      if (unavailable.length === 1) assert.match(await status.innerText(), new RegExp('Saved ' + unavailable[0] + ' sends', 'i'));

      await page.evaluate(installStores, { records, wallet, unavailable: [] });
      await page.getByRole('button', { name: 'Retry saved sends' }).click();
      await status.waitFor({ state: 'detached' });
      assert.deepEqual((await choices.evaluateAll(options => options.map(o => o.value))).sort(), backups.map(b => b.operation.proposalId));
      for (const { backup } of records.filter(record => unavailable.includes(record.kind))) {
        await page.getByLabel('Saved send').selectOption(backup.operation.proposalId);
        await deliver(page, backup);
      }
    });
  }

  await t.test('rejects scalar fields mixed into either portable format', async test => {
    const page = await openRecovery(test, []);
    for (const original of backups) {
      for (const field of ['faucetId', 'amount']) {
        await openBackup(page, original);
        await page.getByRole('button', { name: 'Check funding receipt' }).waitFor();
        await openBackup(page, { ...original, file: { ...original.file, [field]: null } });
        await page.getByRole('alert').filter({ hasText: /one asset description/ }).waitFor();
        assert.equal(await page.getByRole('button', { name: 'Check funding receipt' }).count(), 0);
      }
    }
  });
});
