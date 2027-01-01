import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { cp, readFile, writeFile } from 'node:fs/promises';
import { extname, join, resolve, sep } from 'node:path';
import { test } from 'node:test';
import { build } from 'vite';
import { consumerProject, installConsumer, launchChrome, launchConsumer, root, subtest } from './consumer.mjs';
import { issuer, native, recipient, sender } from './dapp/accounts.js';
import { testPayerSwitch } from './dapp/checkout.mjs';
import { offerId, paybackId } from './dapp/swap-offer.js';
import { testPayoutImport } from './payout-import.mjs';
import { testLocalProver } from './local-prover.mjs';
import { testPublicOutput } from './public-output.mjs';
import { testMerchantInbox } from './merchant-inbox.mjs';
import { testPrivateSendAdapter } from './adapter-private-send.mjs';
import { testPayoutAdapter, testRawPayoutAdapter } from './adapter-payout.mjs';
import { payoutId } from './dapp/payout.js';

const orders = { declined: 'aba00000-0000-4000-8000-000000000001', approved: 'aba00000-0000-4000-8000-000000000002',
  pending: 'aba00000-0000-4000-8000-000000000003', lost: 'aba00000-0000-4000-8000-000000000004' };
const merchantHtml = '<!doctype html><meta charset="utf-8"><script type="module" src="/merchant.js"></script>';
const hostHtml = `<!doctype html><meta charset="utf-8">
  <iframe id="partner"></iframe><iframe id="sibling"></iframe><iframe id="third"></iframe>
  <button id="share">Share Miden address</button>
  <div id="choice" hidden><output></output><button id="yes">Allow</button><button id="no">Decline</button></div>
  <script type="module" src="/host.js"></script>`;

async function bundle(dir, signal, archive = process.env.GOTTY_DAPP_TARBALL) {
  await installConsumer(dir, signal, {
    archive,
    dependencies: [
      '@miden-sdk/miden-wallet-adapter-base@0.19.0', '@miden-sdk/miden-wallet-adapter-react@0.19.0',
      '@miden-sdk/react@0.19.0', 'react@19.2.7', 'react-dom@19.2.7',
    ],
  });
  for (const name of ['accounts.js', 'host.js', 'merchant.js', 'swap-offer.js', 'payout.js', 'payout-import.js']) await cp(new URL('./dapp/' + name, import.meta.url), join(dir, name));
  await writeFile(join(dir, 'payout-import.html'), '<!doctype html><script type="module" src="/payout-import.js"></script>');
  await writeFile(join(dir, 'host.html'), hostHtml);
  await writeFile(join(dir, 'merchant.html'), merchantHtml);
  signal.throwIfAborted();
  await build({ root: dir, configFile: false, logLevel: 'error', worker: { format: 'es' },
    build: { target: 'esnext', rollupOptions: { input: [join(dir, 'host.html'), join(dir, 'merchant.html'), join(dir, 'payout-import.html')] } } });
  signal.throwIfAborted();
  await cp(new URL('./dapp/react-wallet.jsx', import.meta.url), join(dir, 'react-wallet.jsx'));
  await writeFile(join(dir, 'wallet.html'), '<!doctype html><main></main><script type="module" src="/react-wallet.jsx"></script>');
  for (const name of ['adapter-checkout', 'checkout', 'shared/styles.css']) {
    await cp(join(root, 'examples', name), join(dir, name), { recursive: true });
  }
  // The official React barrel also exports a signer provider. Keep its optional WASM lazy in this merchant build.
  signal.throwIfAborted();
  await build({ root: dir, base: '/react/', configFile: false, logLevel: 'error', worker: { format: 'es' },
    esbuild: { jsx: 'automatic' },
    define: {
      'import.meta.env.VITE_CHECKOUT_HOST_ORIGIN': 'window.fixtureHost',
      'import.meta.env.VITE_CHECKOUT_RECIPIENT': 'window.fixtureRecipient',
      'import.meta.env.VITE_CHECKOUT_FAUCET_ID': 'window.fixtureFaucet',
    },
    resolve: { alias: [{ find: /^@miden-sdk\/miden-sdk$/, replacement: '@miden-sdk/miden-sdk/lazy' }] },
    build: { target: 'esnext', outDir: join(dir, 'dist', 'react'), rollupOptions: { input: ['wallet.html', 'adapter-checkout/index.html', 'checkout/index.html'].map(path => join(dir, path)) } } });
}

// A redirect through the expected origin keeps the same iframe WindowProxy while changing the document's origin.
async function serve(dir, redirectOrigin) {
  const types = { '.html': 'text/html', '.js': 'application/javascript', '.wasm': 'application/wasm' };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/mock-rpc/' + offerId) {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ paybackNoteId: paybackId }));
      return;
    }
    if (url.pathname === '/mock-rpc/' + payoutId) { res.writeHead(204).end(); return; }
    if (url.pathname === '/redirect' && redirectOrigin) {
      res.writeHead(302, { location: redirectOrigin + '/merchant.html' + url.search }).end();
      return;
    }
    const file = resolve(dir, '.' + url.pathname);
    if (!file.startsWith(dir + sep)) { res.writeHead(404).end(); return; }
    try { const bytes = await readFile(file); res.writeHead(200, { 'content-type': types[extname(file)] ?? 'application/octet-stream' }).end(bytes); }
    catch { res.writeHead(404).end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { origin: 'http://127.0.0.1:' + server.address().port, close: () => new Promise(resolve => server.close(resolve)) };
}

async function start(page, origins, redirect = false) {
  const url = new URL('/host.html', origins.host);
  url.searchParams.set('merchant', origins.merchant);
  url.searchParams.set('third', origins.third);
  if (redirect) url.searchParams.set('redirect', '1');
  await page.goto(url.href);
  await page.evaluate(() => window.lab.start());
  for (const f of page.frames().slice(1)) await f.waitForFunction(() => window.merchant);
  const partner = await (await page.locator('#partner').elementHandle()).contentFrame();
  const sibling = await (await page.locator('#sibling').elementHandle()).contentFrame();
  const third = await (await page.locator('#third').elementHandle()).contentFrame();
  return { partner, sibling, third };
}
async function beginConnect(frame, privateFill = false) {
  await frame.evaluate(privateFill => { window.answer = window.merchant.connect(privateFill).then(address => ({ address }), err => ({ code: err.code })); }, privateFill);
}
async function barrier(page, frame, token) {
  await frame.evaluate(id => window.merchant.barrier(id), token);
  await page.waitForFunction(id => window.lab.ownsBarrier(id), token);
}
async function decide(page, kind, allow) {
  const prompt = page.locator('#choice[data-kind="' + kind + '"]');
  await prompt.waitFor({ state: 'visible', timeout: 8000 });
  const review = JSON.parse(await prompt.locator('output').innerText());
  await prompt.getByRole('button', { name: allow ? 'Allow' : 'Decline' }).click();
  return review;
}
async function beginPay(frame, id, amount = 1000) {
  await frame.evaluate(([key, n]) => { window.payment = window.merchant.pay(key, n).then(v => ({ value: v }), e => ({ error: String(e) })); }, [id, amount]);
}
async function shareSwapHost(page, origins) {
  const frames = await start(page, origins);
  await page.evaluate(() => window.lab.enablePrivateSwaps());
  await page.getByRole('button', { name: 'Share Miden address' }).click();
  await beginConnect(frames.partner, true);
  assert.deepEqual(await frames.partner.evaluate(() => window.answer), { address: sender.address });
  return frames;
}
async function beginFill(frame, id) {
  await frame.evaluate(id => { window.fillResult = Promise.resolve().then(() => window.merchant.fill(id))
    .then(value => ({ value }), error => ({ code: error.code })); }, id);
}
async function sharePayoutHost(page, origins, features = ['privateP2idClaim']) {
  const { partner } = await start(page, origins);
  await page.evaluate(() => { window.lab.enablePrivateSwaps(); window.lab.enablePrivateClaims(); });
  await page.getByRole('button', { name: 'Share Miden address' }).click();
  await beginConnect(partner, features);
  assert.deepEqual(await partner.evaluate(() => window.answer), { address: sender.address });
  return partner;
}
async function beginClaim(frame, id, options = {}) {
  await frame.evaluate(([id, options]) => {
    window.payout = Promise.resolve().then(() => window.merchant.claim(id, options)).then(value => ({ value }), error => ({ code: error.code }));
  }, [id, options]);
}

async function privateMerchant(page, origins) {
  const { partner } = await start(page, origins);
  await page.evaluate(() => window.lab.enablePrivateSends());
  await page.getByRole('button', { name: 'Share Miden address' }).click();
  await beginConnect(partner, ['privateP2idSend']);
  assert.deepEqual(await partner.evaluate(() => window.answer), { address: sender.address });
  return partner;
}

async function fundMerchant(page, partner, id) {
  await partner.evaluate(id => { window.funding = window.merchant.privatePay(id); }, id);
  await decide(page, 'send-disclosure', true);
  return decide(page, 'private-payment', true);
}

async function collectMerchant(page, partner, id, allow = true, failSave = false) {
  await partner.evaluate(([id, fail]) => { window.collection = window.merchant.receive(id, fail).catch(e => e.code ?? e.message); }, [id, failSave]);
  const request = await decide(page, 'share-file', allow);
  return { request, result: await partner.evaluate(() => window.collection) };
}

async function changeSavedOrder(page, origin, requestId, change) {
  await page.evaluate(async ({ key, change }) => {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open('gotty-dapp-payments-v1');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction('payments', 'readwrite');
        tx.oncomplete = resolve;
        tx.onabort = () => reject(tx.error);
        const store = tx.objectStore('payments');
        if (change === 'forget') { store.delete(key); return; }
        const read = store.get(key);
        read.onsuccess = () => {
          const row = read.result;
          if (change === 'review') {
            delete row.operation.txId;
            delete row.operation.txExpiresAt;
          } else {
            row.operation.txId = '0x' + 'aa'.repeat(32);
          }
          store.put(row);
        };
      });
    } finally { db.close(); }
  }, { key: [origin, 'testnet', sender.id, requestId], change });
}

// Local proof time varies with CPU load. Give it its own install and deadline.
test('the installed on-device prover allows cancellation and retries the same execution without calling a service', { timeout: 240_000 }, async t => {
  const { page, origin } = await launchConsumer(t, 'prove.js', process.env.GOTTY_DAPP_TARBALL);
  await testLocalProver(page, origin);
});

// A legacy merchant and host can upgrade in either order. Build the two versions in independent consumers.
const testnetMerchant = process.env.GOTTY_TESTNET_MERCHANT_TARBALL;
test('the packaged payment bridge authenticates the requesting frame and authorizes each order at most once',
  { timeout: testnetMerchant ? 480_000 : 240_000 },
  async t => {
    const { dir, open } = await consumerProject(t, 'gotty-dapp-browser-', bundle);
    const dist = join(dir, 'dist');
    const partner = testnetMerchant && await consumerProject(t, 'gotty-testnet-merchant-',
      (path, signal) => bundle(path, signal, testnetMerchant));
    const merchantDist = partner ? join(partner.dir, 'dist') : dist;
    const third = await open(() => serve(merchantDist));
    const merchant = await open(() => serve(merchantDist, third.origin));
    const host = await open(() => serve(dist));
    const origins = { host: host.origin, merchant: merchant.origin, third: third.origin };
    const browser = await open(launchChrome);
    async function fresh(run, { allowMerchantWasm = false } = {}) {
      const context = await browser.newContext();
      const forbidden = [];
      await context.route(/^https?:/, route => {
        const { origin, pathname } = new URL(route.request().url());
        if (!allowMerchantWasm && pathname.endsWith('.wasm') && route.request().frame().parentFrame()) {
          forbidden.push({ origin, asset: 'merchant loaded Miden WASM' });
          return route.abort();
        }
        if (Object.values(origins).includes(origin)) return route.continue();
        forbidden.push({ origin, method: route.request().method() });
        return route.abort();
      });
      const page = await context.newPage();
      try { await run(page); assert.deepEqual(forbidden, []); } finally { await context.close(); }
    }
    const grantTest = testnetMerchant ? 'a mixed Testnet pairing refuses a Mainnet connection'
      : 'an installed Mainnet adapter needs a fresh grant after Testnet and new consent for every balance read';
    await subtest(t, grantTest, () => fresh(async page => {
      const { partner } = await start(page, origins);
      const testnet = { network: 'testnet', address: sender.address, faucetId: issuer.address + '_qr7qqq9wr6w' };
      const mainnet = { network: 'mainnet', address: 'mm1azd2pvhmh0ms6strzru42028wg0tk7v6',
        genesisCommitment: '0x059cbb0195177b6e39f64f489912ef503cd8d3dffdf1a38b31f3cb504d1ebcef',
        faucetId: 'mm1arnfum9xuwwlrvgvrefejwvlavn3vk24_qr7qqq9wr6w' };
      const attach = profile => page.evaluate(profile => window.lab.grantBalances(profile), profile);
      const open = network => partner.evaluate(network => window.merchant.assetAdapter(network).catch(() => null), network);
      await attach(testnet);
      assert.equal(await open('mainnet'), null);
      assert.equal(await open('testnet'), sender.address);
      if (testnetMerchant) return;
      await partner.evaluate(() => { window.original = window.assetAdapter; });
      await attach(mainnet);
      await partner.waitForFunction(() => window.original.address === null);
      assert.equal(await partner.evaluate(() => window.original.requestAssets().then(() => true, () => false)), false);
      assert.equal(await open('testnet'), null);
      assert.equal(await open('mainnet'), mainnet.address);
      for (const allow of [false, true]) {
        await partner.evaluate(() => { window.read = window.assetAdapter.requestAssets().catch(() => null); });
        const disclosure = await decide(page, 'balances', allow);
        assert.deepEqual(disclosure, { origin: origins.merchant, accountId: sender.id, address: mainnet.address,
          network: 'mainnet', genesisCommitment: mainnet.genesisCommitment });
        assert.deepEqual(await partner.evaluate(() => window.read), allow ? [{ faucetId: mainnet.faucetId, amount: '18000001' }] : null);
      }
      assert.equal(await page.evaluate(() => window.lab.effects.balanceReads), 1);
    }));
    await subtest(t, 'WalletProvider clears the former payer when its document resumes from a persisted lifecycle', () => fresh(async page => {
      const { partner } = await start(page, origins);
      await page.evaluate(() => {
        window.merchantMethods = [];
        window.addEventListener('message', e => {
          if (e.source === document.querySelector('#partner').contentWindow && e.data?.protocol === 'gotty:payment') {
            window.merchantMethods.push(e.data.method);
          }
        });
      });
      await partner.goto(origins.merchant + '/react/wallet.html?host=' + encodeURIComponent(origins.host));
      const connect = partner.getByRole('button', { name: 'Connect wallet' });
      await connect.waitFor();
      assert.deepEqual(await page.evaluate(() => window.merchantMethods), []);
      await page.getByRole('button', { name: 'Share Miden address' }).click();
      await connect.click();
      await partner.getByText(sender.address, { exact: true }).waitFor();
      assert.equal(await partner.evaluate(() => typeof window.checkoutWallet.requestConsume), 'undefined');
      assert.equal(await partner.evaluate(() => 'receivePrivatePayment' in window.checkoutWallet.wallet.adapter), false);
      // Deterministic lifecycle events exercise the real provider even if the browser evicts the page from BFCache.
      await partner.evaluate(() => {
        window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
        window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
      });
      await partner.getByText('Disconnected', { exact: true }).waitFor({ timeout: 3000 });
      await page.waitForFunction(() => window.merchantMethods.includes('disconnect'));
      assert.deepEqual(await page.evaluate(() => window.merchantMethods), ['connect', 'disconnect']);
      assert.deepEqual(await page.evaluate(() => window.lab.effects.requestReviews), []);
      await page.evaluate(() => window.lab.grantAgain());
      await connect.click();
      await partner.getByText(sender.address, { exact: true }).waitFor();
    }));
    await subtest(t, 'a packaged wallet imports a private payout through the browser RPC and store', t =>
      fresh(page => testPayoutImport(t, page, host.origin)));
    await subtest(t, 'React reads an authentic public Note and rejects a different amount under the same included hash', () =>
      fresh(async page => testPublicOutput(page, origins, (await start(page, origins)).partner, decide), { allowMerchantWasm: true }));
    await subtest(t, 'React claims a private NoteFile once across both official methods, a reload and a switch of account', () =>
      fresh(async page => testPayoutAdapter(page, origins, (await start(page, origins)).partner, decide)));
    await subtest(t, 'React negotiates the private grant and distinguishes another executor of a raw private Note', () =>
      fresh(async page => testRawPayoutAdapter(page, origins, (await start(page, origins)).partner, decide)));
    await subtest(t, 'React reserves a private merchant payment once and redelivers its original after a lost acknowledgment', () =>
      fresh(async page => testPrivateSendAdapter(page, origins, (await start(page, origins)).partner, decide)));
    await subtest(t, 'the React merchant inbox isolates another recipient and the classic checkout, and recovers the original by address alias', () =>
      fresh(async page => testMerchantInbox(page, origins, (await start(page, origins)).partner, decide)));
    for (const checkout of ['classic', 'React']) {
      await subtest(t, checkout + ' checkout isolates a second payer and recovers the first payer’s order without another charge', () =>
        fresh(async page => testPayerSwitch(page, origins, (await start(page, origins)).partner, decide, checkout)));
    }
    await subtest(t, 'a private merchant saves the funded original after reload and acknowledges only successful delivery', async () => fresh(async page => {
      const partner = await privateMerchant(page, origins);
      assert.deepEqual(await partner.evaluate(id => window.merchant.receive(id), orders.approved), { state: 'unavailable' });
      assert.equal(await partner.evaluate(([id, to]) => window.merchant.privatePay(id, to).then(() => 'accepted', e => e.code),
        [orders.approved, sender.id]), 'invalid_request');
      const { review } = await fundMerchant(page, partner, orders.approved);
      const paid = await partner.evaluate(() => window.funding);
      assert.equal(paid.status, 'included');
      assert.equal(review.recipient, recipient.id);
      assert.equal(review.amount, '211');
      assert.equal(review.fee, '126');
      const stored = await page.evaluate(async id => {
        const saved = await window.lab.savedDelivery(id);
        return { noteId: saved.file.noteId, bytes: Array.from(saved.file.bytes), acknowledged: saved.acknowledged };
      }, orders.approved);
      assert.equal(stored.noteId, review.noteId);
      assert.equal(stored.acknowledged, undefined);
      assert.equal(await partner.evaluate(id => localStorage.getItem('test-delivery:' + id), orders.approved), null);
      await page.evaluate(() => window.lab.interruptPrivateFileAt('unconfirmed'));
      assert.deepEqual(await partner.evaluate(id => window.merchant.receive(id), orders.approved), { state: 'awaiting-funding' });
      const reopened = await privateMerchant(page, origins);
      assert.deepEqual(await reopened.evaluate(id => window.merchant.status(id), orders.approved), paid);
      const declined = await collectMerchant(page, reopened, orders.approved, false);
      assert.equal(declined.result, 'denied');
      const failure = await collectMerchant(page, reopened, orders.approved, true, true);
      assert.equal(failure.result, 'Merchant storage is unavailable');
      assert.equal(await page.evaluate(async id => !!(await window.lab.savedDelivery(id)).acknowledged, orders.approved), false);
      const accepted = await collectMerchant(page, reopened, orders.approved);
      assert.deepEqual(accepted.result, { state: 'acknowledged' });
      assert.deepEqual([accepted.request.noteId, accepted.request.txId, accepted.request.block], [stored.noteId, paid.txId, paid.block]);
      assert.deepEqual(await reopened.evaluate(id => JSON.parse(localStorage.getItem('test-delivery:' + id)), orders.approved),
        { noteId: stored.noteId, bytes: stored.bytes });
      assert.equal(await page.evaluate(async id => (await window.lab.savedDelivery(id)).acknowledged, orders.approved), true);
      assert.deepEqual(await reopened.evaluate(id => window.merchant.privatePay(id), orders.approved), paid);
      assert.equal(await page.evaluate(() => window.lab.observedOnChain()), 1);
      assert.deepEqual(await page.evaluate(() => window.lab.effects.authorizations), []);
    }));
    await subtest(t, 'losing a private payment file at the pre-signature checkpoint stops funding and delivery', async () => fresh(async page => {
      const partner = await privateMerchant(page, origins);
      await page.evaluate(() => window.lab.interruptPrivateFileAt('before-signature'));
      await fundMerchant(page, partner, orders.approved);
      assert.deepEqual(await partner.evaluate(() => window.funding), { status: 'unknown' });
      assert.deepEqual(await partner.evaluate(id => window.merchant.receive(id), orders.approved), { state: 'unavailable' });
      assert.equal(await page.evaluate(() => window.lab.observedOnChain()), 0);
      assert.deepEqual(await page.evaluate(() => window.lab.effects.authorizations), []);
    }));
    await subtest(t, 'changing the recipient grant at the same origin hides its previous private invoice and file', async () => fresh(async page => {
      const partner = await privateMerchant(page, origins);
      await fundMerchant(page, partner, orders.approved);
      const receipt = await partner.evaluate(() => window.funding);
      async function changeRecipient(to) {
        await page.evaluate(id => { window.lab.enablePrivateSends(id); window.lab.grantAgain(); }, to);
        await beginConnect(partner, ['privateP2idSend']);
        assert.deepEqual(await partner.evaluate(() => window.answer), { address: sender.address });
      }
      await changeRecipient(issuer.id);
      assert.deepEqual(await partner.evaluate(id => window.merchant.status(id), orders.approved), { status: 'unknown' });
      assert.deepEqual(await partner.evaluate(id => window.merchant.receive(id), orders.approved), { state: 'unavailable' });
      await changeRecipient(recipient.address);
      assert.deepEqual(await partner.evaluate(id => window.merchant.status(id), orders.approved), receipt);
      assert.equal(await page.evaluate(() => window.lab.observedOnChain()), 1);
    }));
    for (const change of ['forget', 'review']) {
      await subtest(t, 'a recovered private receipt survives a changed journal: ' + change, async () => fresh(async page => {
        const payer = await privateMerchant(page, origins);
        await fundMerchant(page, payer, orders.approved);
        const funded = await payer.evaluate(() => window.funding);
        await changeSavedOrder(page, origins.merchant, orders.approved, change);
        const restored = await privateMerchant(page, origins);
        await page.evaluate(() => window.lab.interruptPrivateFileAt('unconfirmed'));
        const status = () => restored.evaluate(id => window.merchant.status(id), orders.approved);
        assert.deepEqual(await status(), { status: change === 'forget' ? 'unknown' : 'confirmed' });
        await page.evaluate(() => window.lab.interruptPrivateFileAt(undefined));
        assert.deepEqual(await status(), funded);
        assert.deepEqual(await restored.evaluate(id => window.merchant.privatePay(id), orders.approved), funded);
        assert.deepEqual(await page.evaluate(() => window.lab.effects.prompts), []);
        assert.equal(await restored.evaluate(id => localStorage.getItem('test-delivery:' + id), orders.approved), null);
        assert.equal(await page.evaluate(() => window.lab.observedOnChain()), 1);
      }));
    }
    await subtest(t, 'a contradictory transaction checkpoint during delivery keeps the file at the payer', async () => fresh(async page => {
      const payer = await privateMerchant(page, origins);
      await fundMerchant(page, payer, orders.approved);
      const funded = await payer.evaluate(() => window.funding);
      const restored = await privateMerchant(page, origins);
      await restored.evaluate(id => { window.collection = window.merchant.receive(id).catch(error => ({ state: error.code })); }, orders.approved);
      await page.locator('#choice[data-kind="share-file"]').waitFor({ state: 'visible' });
      assert.deepEqual(await page.evaluate(() => window.lab.effects.fundingReads), [funded.txId]);
      await changeSavedOrder(page, origins.merchant, orders.approved, 'different-tx');
      await decide(page, 'share-file', true);
      assert.deepEqual(await restored.evaluate(() => window.collection), { state: 'unavailable' });
      assert.equal(await restored.evaluate(id => localStorage.getItem('test-delivery:' + id), orders.approved), null);
      assert.equal(await page.evaluate(async id => Boolean((await window.lab.savedDelivery(id)).acknowledged), orders.approved), false);
    }));
    await subtest(t, 'a private feature belongs to the granted frame at the selected origin', async () => fresh(async page => {
      const publicOnly = await start(page, origins);
      await page.getByRole('button', { name: 'Share Miden address' }).click();
      await beginConnect(publicOnly.partner, true);
      assert.deepEqual(await publicOnly.partner.evaluate(() => window.answer), { code: 'unsupported_feature' });
      const { sibling, third } = await shareSwapHost(page, origins);
      const replies = await Promise.all([sibling, third].map(async frame => {
        await beginConnect(frame, true);
        return frame.evaluate(() => window.answer);
      }));
      assert.deepEqual(replies, [{ code: 'unavailable' }, { code: 'unavailable' }]);
      assert.deepEqual(await page.evaluate(() => window.lab.effects.prompts), []);
    }));
    for (const action of ['decline', 'navigate']) {
      await subtest(t, action + ' during private disclosure keeps the note out of the RPC', async () => fresh(async page => {
        const reads = [];
        page.on('request', request => { if (request.url().includes('/mock-rpc/')) reads.push(request.url()); });
        const { partner } = await shareSwapHost(page, origins);
        await beginFill(partner, orders.declined);
        const disclosure = page.locator('#choice[data-kind="swap-disclosure"]');
        await disclosure.waitFor({ state: 'visible', timeout: 8000 });
        if (action === 'decline') {
          await decide(page, 'swap-disclosure', false);
          assert.deepEqual(await partner.evaluate(() => window.fillResult), { value: { status: 'denied' } });
        } else {
          await page.evaluate(() => window.lab.navigate());
          await disclosure.waitFor({ state: 'hidden' });
        }
        assert.deepEqual(reads, []);
        const effects = await page.evaluate(() => window.lab.effects);
        assert.deepEqual(effects.prompts, ['swap-disclosure']);
        assert.deepEqual(effects.authorizations, []);
        assert.deepEqual(await page.evaluate(() => window.lab.swapCharges()), []);
      }));
    }
    await subtest(t, 'a private fill charges once and its receipt survives a changed feature grant', async () => fresh(async page => {
      const reads = [];
      page.on('request', request => { if (request.url().includes('/mock-rpc/')) reads.push(request.url()); });
      const { partner } = await shareSwapHost(page, origins);
      assert.equal(await partner.evaluate(id => window.merchant.fill(id, 212).then(() => 'accepted', error => error.code), orders.approved), 'invalid_request');
      assert.deepEqual(reads, []);
      assert.deepEqual(await page.evaluate(() => window.lab.effects.prompts), []);
      await partner.evaluate(id => {
        window.swapReplies = [];
        window.addEventListener('message', event => {
          if (event.source === window.parent && event.data?.requestId === id) window.swapReplies.push(event.data);
        });
      }, orders.approved);
      await beginFill(partner, orders.approved);
      const consent = await decide(page, 'swap-disclosure', true);
      const pay = { faucetId: native, amount: '37' }, receive = { faucetId: issuer.id, amount: '211' };
      assert.equal(consent.origin, origins.merchant);
      assert.equal(consent.requestId, orders.approved);
      assert.deepEqual(consent.disclosure, { action: 'swap-fill', accountId: sender.id, noteId: offerId, pay, receive,
        guardian: { url: 'https://guardian.invalid', receives: 'full-input-note' },
        rpc: { url: origins.host + '/mock-rpc', receives: 'sync-queries-and-proven-transaction', noteLookup: 'input-note-id' },
        prover: { url: 'https://prover.invalid', receives: 'transaction-witness' }, validators: { receives: 'transaction-inputs' } });
      const { origin, requestId, review } = await decide(page, 'swap-fill', true);
      assert.deepEqual([origin, requestId, review.kind, review.operation.accountId], [origins.merchant, orders.approved, 'swap-fill', sender.id]);
      assert.deepEqual([review.noteId, review.makerId, review.pay, review.receive], [offerId, recipient.id, pay, receive]);
      assert.deepEqual([review.paybackNoteId, review.paybackVisibility, review.fee, review.feeFaucetId], [paybackId, 'private', '126', native]);
      const receipt = { status: 'included', txId: '0x' + (500).toString(16).padStart(64, '0'), block: 29 };
      assert.deepEqual(await partner.evaluate(() => window.fillResult), { value: receipt });
      assert.deepEqual(await partner.evaluate(id => window.merchant.fill(id), orders.approved), receipt);
      assert.deepEqual(await partner.evaluate(id => window.merchant.status(id), orders.approved), receipt);
      const replies = await partner.evaluate(() => window.swapReplies);
      assert.deepEqual(replies.map(message => message.method), ['requestSwapFill', 'requestSwapFill', 'getPaymentStatus']);
      for (const message of replies) {
        assert.deepEqual(Object.keys(message).sort(), ['protocol', 'version', 'nonce', 'messageId', 'type', 'method', 'requestId', 'result'].sort());
        assert.deepEqual(message.result, receipt);
      }
      assert.deepEqual(reads, [origins.host + '/mock-rpc/' + offerId]);
      assert.deepEqual(await page.evaluate(() => window.lab.effects.authorizations), [review.id]);

      const downgraded = await start(page, origins);
      await page.getByRole('button', { name: 'Share Miden address' }).click();
      await beginConnect(downgraded.partner); await downgraded.partner.evaluate(() => window.answer);
      assert.deepEqual(await downgraded.partner.evaluate(id => window.merchant.status(id), orders.approved), { status: 'unknown' });
      assert.equal(await page.evaluate(() => window.lab.effects.statusReads), 0);
      assert.equal(await downgraded.partner.evaluate(id => window.merchant.pay(id).then(() => 'funded', error => error.code), orders.approved), 'conflict');
      assert.deepEqual(await page.evaluate(() => window.lab.effects.prepares), []);

      const restored = await shareSwapHost(page, origins);
      assert.deepEqual(await restored.partner.evaluate(id => window.merchant.status(id), orders.approved), receipt);
      assert.equal(await page.evaluate(() => window.lab.effects.statusReads), 1);
      assert.deepEqual(await page.evaluate(() => window.lab.effects.prompts), []);
      assert.deepEqual(await page.evaluate(() => window.lab.swapCharges()), [{ pay: '37', receive: '211', fee: '126' }]);
    }));
    await subtest(t, 'a private order recovers its signed approval through the private host prompt', async () => fresh(async page => {
      const { partner } = await shareSwapHost(page, origins);
      await page.evaluate(() => window.lab.interruptSignedPublication());
      await beginFill(partner, orders.lost);
      await decide(page, 'swap-disclosure', true);
      const approved = await decide(page, 'swap-fill', true);
      const resumed = await decide(page, 'swap-resume', true);
      assert.deepEqual(resumed, approved);
      assert.equal((await partner.evaluate(() => window.fillResult)).value.status, 'included');
      const effects = await page.evaluate(() => window.lab.effects);
      assert.deepEqual(effects.authorizations, [approved.review.id]);
      assert.deepEqual(effects.resumed, [approved.review.id]);
      assert.deepEqual(await page.evaluate(() => window.lab.swapCharges()), [{ pay: '37', receive: '211', fee: '126' }]);
    }));
    for (const boundary of ['disconnected journal', 'before signature', 'after signature', 'during recovery lookup', 'unsaved transaction']) {
      await subtest(t, 'a private order requires its durable checkpoint: ' + boundary, async () => fresh(async page => {
        const { partner } = await shareSwapHost(page, origins);
        await page.evaluate(step => {
          window.lab.loseReservationAt(step);
          if (step === 'during recovery lookup') window.lab.interruptSignedPublication();
        }, boundary);
        await beginFill(partner, orders.lost);
        await decide(page, 'swap-disclosure', true);
        await decide(page, 'swap-fill', true);
        if (boundary === 'during recovery lookup') await decide(page, 'swap-resume', true);
        const result = await partner.evaluate(() => window.fillResult);
        assert.ok(result.code === 'unavailable' || result.value?.status === 'unknown');
        assert.deepEqual(await page.evaluate(() => window.lab.swapCharges()), []);
        await beginFill(partner, orders.lost);
        await partner.evaluate(() => window.fillResult);
        const effects = await page.evaluate(() => window.lab.effects);
        assert.equal(effects.prepares.length, 1);
        assert.equal(effects.authorizations.length, ['before signature', 'disconnected journal'].includes(boundary) ? 0 : 1);
        assert.deepEqual(effects.resumed, []);
      }));
    }
    await subtest(t, 'the checkout attributes a private payout only to the order and feature that claimed it', async () => fresh(async page => {
      const partner = await sharePayoutHost(page, origins, ['privateP2idClaim', 'privateSwapFill']);
      const lookups = [];
      page.on('request', request => { if (request.url().endsWith('/mock-rpc/' + payoutId)) lookups.push(request.url()); });
      for (const mismatch of [{ amount: 212 }, { issuer: native }, { issuer: '0x' + '00'.repeat(15) }, { file: 'offer' }, { file: 'malformed' }]) {
        const id = crypto.randomUUID();
        await beginClaim(partner, id, mismatch);
        assert.deepEqual(await partner.evaluate(() => window.payout), { code: 'invalid_request' });
        assert.deepEqual(await partner.evaluate(id => window.merchant.status(id), id), { status: 'denied' });
        await beginClaim(partner, id);
        assert.deepEqual(await partner.evaluate(() => window.payout), { code: 'conflict' });
      }
      const interrupted = crypto.randomUUID();
      await page.evaluate(() => window.lab.interruptIssuerDecoder());
      await beginClaim(partner, interrupted);
      assert.deepEqual(await partner.evaluate(() => window.payout), { code: 'unavailable' });
      assert.deepEqual(await partner.evaluate(id => window.merchant.status(id), interrupted), { status: 'unknown' });
      assert.deepEqual(lookups, []);
      assert.deepEqual(await page.evaluate(() => window.lab.effects.prompts), []);
      await beginClaim(partner, orders.approved);
      const disclosed = await decide(page, 'claim-disclosure', true);
      assert.equal(disclosed.disclosure.noteId, payoutId);
      assert.equal(disclosed.disclosure.rpc.noteLookup, 'input-note-id');
      const { review } = await decide(page, 'claim', true);
      assert.deepEqual([review.recipientId, review.senderId, review.faucetId, review.amount, review.fee, review.feeFaucetId],
        [sender.id, recipient.id, issuer.id, '211', '126', native]);
      const { value: receipt } = await partner.evaluate(() => window.payout);
      assert.equal(receipt.status, 'included');
      assert.equal(lookups.length, 1);
      await beginFill(partner, orders.approved);
      assert.deepEqual(await partner.evaluate(() => window.fillResult), { code: 'conflict' });
      const swapOnly = await sharePayoutHost(page, origins, ['privateSwapFill']);
      assert.deepEqual(await swapOnly.evaluate(id => window.merchant.status(id), orders.approved), { status: 'unknown' });
      assert.equal(await page.evaluate(() => window.lab.effects.statusReads), 0);
      const reopened = await sharePayoutHost(page, origins);
      assert.deepEqual(await reopened.evaluate(id => window.merchant.status(id), orders.approved), receipt);
      await beginClaim(reopened, orders.approved);
      assert.deepEqual(await reopened.evaluate(() => window.payout), { value: receipt });
      assert.deepEqual(await page.evaluate(() => window.lab.effects.prompts), []);
      await beginClaim(reopened, orders.pending);
      await decide(page, 'claim-disclosure', true);
      assert.deepEqual(await reopened.evaluate(() => window.payout), { code: 'note_unavailable' });
      assert.deepEqual(await reopened.evaluate(id => window.merchant.status(id), orders.pending), { status: 'unknown' });
      assert.equal(await page.evaluate(() => window.lab.observedOnChain()), 1);
    }));
    await subtest(t, 'an invalid payout cannot replace a decision made in another host tab', async () => fresh(async page => {
      const slow = await sharePayoutHost(page, origins);
      const other = await page.context().newPage();
      const fast = await sharePayoutHost(other, origins);
      const wrong = { amount: 212 };
      for (const [id, sameTerms] of [[orders.declined, true], [orders.approved, false]]) {
        await page.evaluate(() => window.lab.pauseNextLookup());
        await beginClaim(slow, id, wrong);
        await page.waitForFunction(() => window.lab.lookupHeld());
        await beginClaim(fast, id, sameTerms ? wrong : {});
        if (!sameTerms) {
          await decide(other, 'claim-disclosure', true);
          await decide(other, 'claim', true);
        }
        const winner = await fast.evaluate(() => window.payout);
        if (sameTerms) assert.deepEqual(winner, { code: 'invalid_request' });
        else assert.equal(winner.value.status, 'included');
        await page.evaluate(() => window.lab.resumeLookup());
        assert.deepEqual(await slow.evaluate(() => window.payout), sameTerms ? { value: { status: 'denied' } } : { code: 'conflict' });
        assert.deepEqual(await fast.evaluate(id => window.merchant.status(id), id), sameTerms ? { status: 'denied' } : winner.value);
      }
      assert.deepEqual(await page.evaluate(() => window.lab.effects.prompts), []);
      assert.equal((await other.evaluate(() => window.lab.effects.authorizations)).length, 1);
    }));
    await subtest(t, 'losing a known payout reservation keeps its existence private from other grants', async () => fresh(async page => {
      const partner = await sharePayoutHost(page, origins);
      await beginClaim(partner, orders.approved);
      await decide(page, 'claim-disclosure', true);
      await decide(page, 'claim', true);
      assert.equal((await partner.evaluate(() => window.payout)).value.status, 'included');
      await page.evaluate(() => new Promise((resolve, reject) => {
        const deletion = indexedDB.deleteDatabase('gotty-dapp-payments-v1');
        deletion.onsuccess = resolve; deletion.onerror = () => reject(deletion.error);
      }));
      const read = () => partner.evaluate(id => window.merchant.status(id).then(state => state.status, error => error.code), orders.approved);
      assert.equal(await read(), 'unavailable');
      for (const grant of [['privateSwapFill'], false]) {
        await page.evaluate(() => window.lab.grantAgain());
        await beginConnect(partner, grant);
        assert.deepEqual(await partner.evaluate(() => window.answer), { address: sender.address });
        assert.equal(await read(), 'unknown');
      }
      await page.evaluate(() => { indexedDB.open = () => { throw new Error('The entire database is unavailable'); }; });
      assert.equal(await read(), 'unavailable');
      assert.equal(await page.evaluate(() => window.lab.observedOnChain()), 1);
    }));
    await subtest(t, 'an Expected payout can be claimed when it appears, under its original request ID', async () => fresh(async page => {
      const partner = await sharePayoutHost(page, origins);
      await page.evaluate(() => window.lab.payoutUnavailable('awaiting-inclusion'));
      await beginClaim(partner, orders.lost, { file: 'expected' });
      await decide(page, 'claim-disclosure', true);
      assert.deepEqual(await partner.evaluate(() => window.payout), { code: 'note_unavailable' });
      assert.deepEqual(await partner.evaluate(id => window.merchant.status(id), orders.lost), { status: 'unknown' });
      await page.evaluate(() => { window.lab.payoutUnavailable(undefined); window.lab.interruptSignedPublication(); });
      await beginClaim(partner, orders.lost, { file: 'expected' });
      await decide(page, 'claim-disclosure', true);
      const original = await decide(page, 'claim', true);
      assert.deepEqual(await decide(page, 'claim-resume', true), original);
      assert.equal((await partner.evaluate(() => window.payout)).value.status, 'included');
      const e = await page.evaluate(() => window.lab.effects);
      assert.deepEqual(e.authorizations, [original.review.id]);
      assert.deepEqual(e.resumed, e.authorizations);
    }));
    await subtest(t, 'a private payout cannot change its recipient after disclosure or consult the RPC on refusal', async () => fresh(async page => {
      const partner = await sharePayoutHost(page, origins);
      const reads = [];
      page.on('request', request => { if (request.url().endsWith('/mock-rpc/' + payoutId)) reads.push(request.url()); });
      await beginClaim(partner, orders.declined);
      await decide(page, 'claim-disclosure', false);
      assert.deepEqual(await partner.evaluate(() => window.payout), { value: { status: 'denied' } });
      assert.deepEqual(reads, []);
      await page.evaluate(id => window.lab.changeReview({ recipientId: id }), recipient.id);
      await beginClaim(partner, orders.approved);
      await decide(page, 'claim-disclosure', true);
      assert.deepEqual(await partner.evaluate(() => window.payout), { code: 'invalid_request' });
      const e = await page.evaluate(() => window.lab.effects);
      assert.deepEqual(e.authorizations, []);
      assert.deepEqual(e.prompts, ['claim-disclosure', 'claim-disclosure']);
      assert.equal(await page.evaluate(() => window.lab.observedOnChain()), 0);
    }));
    for (const file of ['full', 'expected']) {
      await subtest(t, 'a wallet wrapper cannot substitute the creator of a ' + file + ' payout before approval', async () => fresh(async page => {
        const partner = await sharePayoutHost(page, origins);
        await page.evaluate(id => window.lab.changeReview({ senderId: id }), sender.id);
        await beginClaim(partner, orders.approved, { file });
        await decide(page, 'claim-disclosure', true);
        const result = await Promise.race([
          partner.evaluate(() => window.payout),
          page.locator('#choice[data-kind="claim"]').waitFor({ state: 'visible', timeout: 8000 }).then(() => 'approval was shown'),
        ]);
        assert.deepEqual(result, { code: 'invalid_request' });
        assert.deepEqual(await partner.evaluate(id => window.merchant.status(id), orders.approved), { status: 'unknown' });
        if (file === 'expected') {
          const lookups = [];
          page.on('request', request => { if (request.url().endsWith('/mock-rpc/' + payoutId)) lookups.push(request.url()); });
          await beginClaim(partner, orders.approved, { file });
          await decide(page, 'claim-disclosure', false);
          assert.deepEqual(await partner.evaluate(() => window.payout), { value: { status: 'denied' } });
          assert.deepEqual(await partner.evaluate(id => window.merchant.status(id), orders.approved), { status: 'denied' });
          assert.deepEqual(lookups, []);
        }
        assert.deepEqual(await page.evaluate(() => window.lab.effects.authorizations), []);
      }));
    }
    for (const prompt of ['claim', 'claim-resume']) {
      await subtest(t, 'another device consumes the payout during ' + prompt, async () => fresh(async page => {
        const partner = await sharePayoutHost(page, origins);
        if (prompt === 'claim-resume') await page.evaluate(() => window.lab.interruptSignedPublication());
        await beginClaim(partner, orders.lost);
        await decide(page, 'claim-disclosure', true);
        if (prompt === 'claim-resume') await decide(page, 'claim', true);
        await page.locator('#choice[data-kind="' + prompt + '"]').waitFor({ state: 'visible' });
        await page.evaluate(() => window.lab.payoutUnavailable('consumed'));
        await decide(page, prompt, true);
        assert.deepEqual(await partner.evaluate(() => window.payout), { code: 'note_unavailable' });
        assert.deepEqual(await partner.evaluate(id => window.merchant.status(id), orders.lost), { status: 'unknown' });
        await beginClaim(partner, orders.lost);
        assert.deepEqual(await partner.evaluate(() => window.payout), { value: { status: 'unknown' } });
        const effects = await page.evaluate(() => window.lab.effects);
        assert.equal(effects.prepares.length, 1);
        assert.equal(effects.authorizations.length, prompt === 'claim' ? 0 : 1);
        assert.equal(await page.evaluate(() => window.lab.observedOnChain()), 0);
      }));
    }
    await subtest(t, 'a sibling of the allowed origin and a redirected partner receive no address', async () => fresh(async page => {
      const { partner, sibling, third } = await start(page, origins, true);
      assert.equal(new URL(partner.url()).origin, origins.third);
      assert.equal(new URL(sibling.url()).origin, origins.merchant);
      await page.getByRole('button', { name: 'Share Miden address' }).click();
      const addresses = await Promise.all([partner, sibling, third].map(async f => {
        await beginConnect(f);
        return f.evaluate(() => window.answer);
      }));
      assert.deepEqual(addresses.map(a => a.address), [undefined, undefined, undefined]);
      assert(addresses.every(a => typeof a.code === 'string'));
      assert.deepEqual(await page.evaluate(() => window.lab.effects.prompts), []);
    }));
    await subtest(t, 'a loaded partner cannot obtain the address until the host shares it', async () => fresh(async page => {
      const { partner } = await start(page, origins);
      await beginConnect(partner); await barrier(page, partner, 'connect-sent');
      assert.deepEqual(await partner.evaluate(() => window.answer), { code: 'unavailable' });
      await beginConnect(partner); await barrier(page, partner, 'connecting-again');
      await page.getByRole('button', { name: 'Share Miden address' }).click();
      assert.deepEqual(await partner.evaluate(() => window.answer), { address: sender.address });
      assert.deepEqual(await page.evaluate(() => window.lab.effects.prepares), []);
    }));
    await subtest(t, 'replacing a grant cannot share an account that the previous grant closed', async () => fresh(async page => {
      const { partner } = await start(page, origins);
      await page.getByRole('button', { name: 'Share Miden address' }).click();
      await beginConnect(partner);
      assert.deepEqual(await partner.evaluate(() => window.answer), { address: sender.address });
      const attached = await page.evaluate(() => window.lab.replaceGrantEndingSession());
      await beginConnect(partner);
      assert.deepEqual(await partner.evaluate(() => window.answer), { code: 'unavailable' });
      assert.equal(attached, false);
    }));
    await subtest(t, 'losing both replies leaves the payment unknown and the status check unavailable', async () => fresh(async page => {
      await page.clock.install();
      const { partner } = await start(page, origins);
      await partner.evaluate(() => {
        window.lostReplyMethods = [];
        window.addEventListener('message', event => {
          if (event.source === window.parent && event.data?.type === 'result' && event.data.method !== 'connect') {
            window.lostReplyMethods.push(event.data.method);
            event.stopImmediatePropagation();
          }
        }, { capture: true });
      });
      await page.getByRole('button', { name: 'Share Miden address' }).click();
      await beginConnect(partner); await partner.evaluate(() => window.answer);
      await beginPay(partner, orders.lost);
      await decide(page, 'payment', true);
      await partner.waitForFunction(() => window.lostReplyMethods.includes('requestPayment'));
      await partner.evaluate(id => {
        window.check = window.merchant.status(id).then(v => v, e => ({ code: e.code }));
      }, orders.lost);
      await partner.waitForFunction(() => window.lostReplyMethods.includes('getPaymentStatus'));
      await page.clock.fastForward(60_001);
      assert.deepEqual(await partner.evaluate(() => window.payment), { value: { status: 'unknown' } });
      assert.deepEqual(await partner.evaluate(() => window.check), { code: 'unavailable' });
      assert.equal(await page.evaluate(() => window.lab.observedOnChain()), 1);
    }));
    await subtest(t, 'only a refusal before signing closes an order, including across reloads', async () => fresh(async page => {
      async function connect() {
        const { partner } = await start(page, origins);
        await page.getByRole('button', { name: 'Share Miden address' }).click();
        await beginConnect(partner);
        await partner.evaluate(() => window.answer);
        return partner;
      }
      const first = await connect();
      const failures = [['offline', orders.declined, 'denied'], ['later', orders.lost, 'unknown']];
      for (const [phase, id, status] of failures) {
        await page.evaluate(when => window.lab.rejectAt(when), phase);
        await beginPay(first, id);
        await decide(page, 'payment', true);
        assert.deepEqual(await first.evaluate(() => window.payment), { value: { status } });
      }
      const restored = await connect();
      for (const [, id, status] of failures) {
        assert.deepEqual(await restored.evaluate(key => window.merchant.pay(key), id), { status });
        assert.deepEqual(await restored.evaluate(key => window.merchant.status(key), id), { status });
      }
      assert.deepEqual(await page.evaluate(() => window.lab.effects.prepares), []);
      assert.equal(await restored.evaluate(key => window.merchant.pay(key, 1001).catch(e => e.code), orders.approved), 'unavailable');
      assert.equal(await page.evaluate(() => window.lab.effects.preparationError), 'Insufficient synthetic account balance.');
      await beginPay(restored, orders.approved);
      await decide(page, 'payment', true);
      assert.equal((await restored.evaluate(() => window.payment)).value.status, 'included');
      assert.equal(await page.evaluate(() => window.lab.observedOnChain()), 1);
    }));
    await subtest(t, 'public payment decisions preserve origin, amount, fee, recipient and order identity', async () => fresh(async page => {
      const { partner } = await start(page, origins);
      await page.getByRole('button', { name: 'Share Miden address' }).click();
      await beginConnect(partner);
      assert.deepEqual(await partner.evaluate(() => window.answer), { address: sender.address });
      await beginPay(partner, orders.declined);
      const confirmation = await decide(page, 'payment', false);
      assert.equal(confirmation.origin, origins.merchant);
      assert.equal(confirmation.requestId, orders.declined);
      const review = confirmation.review;
      assert.deepEqual([review.recipient, review.faucetId, review.amount, review.feeFaucetId, review.fee], [recipient.address, issuer.id, '1000', native, '126']);
      assert.deepEqual(await partner.evaluate(() => window.payment), { value: { status: 'denied' } });
      assert.deepEqual(await page.evaluate(() => window.lab.effects.authorizations), []);
      await beginPay(partner, orders.approved);
      await page.locator('#choice[data-kind="payment"]').waitFor({ state: 'visible' });
      await partner.evaluate(id => {
        window.duplicate = window.merchant.pay(id).then(r => r.status, error => error.code);
      }, orders.approved);
      await barrier(page, partner, 'duplicate-sent');
      await decide(page, 'payment', true);
      const result = await partner.evaluate(() => window.payment);
      assert(['busy', 'pending', 'unknown', 'confirmed', 'included'].includes(await partner.evaluate(() => window.duplicate)));
      assert.equal(result.value.status, 'included');
      assert.equal(result.value.block, 29);
      assert.match(result.value.txId, /^0x[\da-f]{64}$/);
      assert.deepEqual(await partner.evaluate(id => window.merchant.status(id), orders.approved), result.value);
      assert.deepEqual(await partner.evaluate(id => window.merchant.pay(id), orders.approved), result.value);
      const sameOrderInHex = await partner.evaluate(id => window.merchant.pay(id, 1000, 'id').then(v => v, e => ({ code: e.code })), orders.approved);
      assert.deepEqual(sameOrderInHex, result.value);
      assert.deepEqual(await partner.evaluate(id => window.merchant.pay(id, 1000, 'routed'), orders.approved), result.value);
      assert.equal(await partner.evaluate(id => window.merchant.pay(id, 1001).then(x => x.status, e => e.code), orders.approved), 'conflict');
      const e = await page.evaluate(() => window.lab.effects);
      assert.equal(e.authorizations.length, 1);
      assert.deepEqual(e.prepares.map(p => p.amount), ['1000', '1000']);
      assert.deepEqual(e.prompts, ['payment', 'payment']);

      // The order exists in IndexedDB. Revoking just the frame while reading it must leave the wallet idle.
      await page.evaluate(() => window.lab.pauseNextLookup());
      await partner.evaluate(id => {
        window.lookup = window.merchant.status(id).then(r => r.status, err => err.code);
      }, orders.approved);
      await page.waitForFunction(() => window.lab.lookupHeld());
      await page.evaluate(() => window.lab.stopSharingAndReleaseLookup());
      assert.equal(await partner.evaluate(() => window.lookup), 'disconnected');
      assert.equal(await page.evaluate(() => window.lab.effects.statusReads), e.statusReads);
      await page.evaluate(() => { window.lab.grantAgain(); window.lab.revokeAfterNextLookup(); });
      await beginConnect(partner);
      assert.deepEqual(await partner.evaluate(() => window.answer), { address: sender.address });
      assert.equal(await partner.evaluate(id => window.merchant.status(id).then(r => r.status, err => err.code), orders.approved), 'disconnected');
      assert.equal(await page.evaluate(() => window.lab.effects.statusReads), e.statusReads);
    }));
    await subtest(t, 'declining a checkout request reveals no balance preflight and never prompts the EVM wallet', async () => fresh(async page => {
      const { partner } = await start(page, origins);
      await page.evaluate(() => window.lab.askBeforePreparing());
      await page.getByRole('button', { name: 'Share Miden address' }).click();
      await beginConnect(partner); await partner.evaluate(() => window.answer);
      await beginPay(partner, orders.declined, 2000);
      const firstStep = await Promise.race([
        page.locator('#choice[data-kind="request"]').waitFor({ state: 'visible', timeout: 8000 }).then(() => 'review'),
        partner.evaluate(() => window.payment),
      ]);
      assert.deepEqual(await page.evaluate(() => window.lab.effects.prepares), []);
      assert.equal(firstStep, 'review');
      const decision = await decide(page, 'request', false);
      assert.equal(decision.origin, origins.merchant);
      assert.equal(decision.requestId, orders.declined);
      assert.equal(decision.amount, '2000');
      assert.deepEqual(await partner.evaluate(() => window.payment), { value: { status: 'denied' } });
      assert.deepEqual(await partner.evaluate(id => window.merchant.pay(id, 2000), orders.declined), { status: 'denied' });
      const effects = await page.evaluate(() => window.lab.effects);
      assert.deepEqual(effects.prepares, []);
      assert.deepEqual(effects.authorizations, []);
      assert.deepEqual(effects.prompts, ['request']);
      assert.equal(await page.evaluate(() => window.lab.observedOnChain()), 0);
    }));
    for (const [label, change] of [['recipient', { recipient: sender.address }], ['issuer', { faucetId: native }]]) {
      await subtest(t, 'a session wrapper returning a different ' + label + ' cannot reserve or prompt for the order', async () => fresh(async page => {
        const { partner } = await start(page, origins);
        await page.evaluate(terms => window.lab.changeReview(terms), change);
        await page.getByRole('button', { name: 'Share Miden address' }).click();
        await beginConnect(partner); await partner.evaluate(() => window.answer);
        const decision = partner.evaluate(id => window.merchant.pay(id).then(v => v, e => ({ code: e.code })), orders.approved);
        const outcome = await Promise.race([decision, page.locator('#choice').waitFor({ state: 'visible', timeout: 8000 }).then(() => 'prompted')]);
        assert.deepEqual(outcome, { code: 'invalid_request' });
        const effects = await page.evaluate(() => window.lab.effects);
        assert.equal(effects.cancellations.length, 1);
        assert.deepEqual(effects.prompts, []);
        assert.deepEqual(effects.authorizations, []);
        // The rejected review left this invoice available for its actual recipient and issuer.
        await page.evaluate(() => window.lab.changeReview(undefined));
        await beginPay(partner, orders.approved); await decide(page, 'payment', true);
        assert.equal((await partner.evaluate(() => window.payment)).value.status, 'included');
      }));
    }
    await subtest(t, 'two wallet tabs sharing storage can fund the same merchant order only once', async () => fresh(async page => {
      const tabs = [page, await page.context().newPage()];
      const frames = await Promise.all(tabs.map(async tab => {
        const { partner } = await start(tab, origins);
        await tab.getByRole('button', { name: 'Share Miden address' }).click();
        await beginConnect(partner); await partner.evaluate(() => window.answer);
        return partner;
      }));
      await Promise.all(frames.map(frame => beginPay(frame, orders.approved)));
      // Simulate users willing to approve in BOTH tabs; the journal decides which prepare may spend.
      const results = await Promise.all(tabs.map(async (tab, i) => {
        const payment = frames[i].evaluate(() => window.payment);
        await Promise.race([payment, tab.locator('#choice[data-kind="payment"] #yes').click({ timeout: 8000 })]);
        return payment;
      }));
      assert(results.some(r => r.value?.status === 'included'));
      const counts = await Promise.all(tabs.map(tab => tab.evaluate(() => window.lab.effects.authorizations.length)));
      assert.equal(counts[0] + counts[1], 1);
    }));
    for (const decision of ['resume', 'status', 'close']) {
      await subtest(t, 'interrupted signed approval in the host survives only an explicit resume: ' + decision, async () => fresh(async page => {
        const { partner } = await start(page, origins);
        await page.evaluate(() => window.lab.interruptSignedPublication());
        await page.getByRole('button', { name: 'Share Miden address' }).click();
        await beginConnect(partner); await partner.evaluate(() => window.answer);
        await beginPay(partner, orders.lost);
        const approved = await decide(page, 'payment', true);
        await page.locator('#choice[data-kind="resume"]').waitFor({ state: 'visible', timeout: 8000 });
        assert.deepEqual(await partner.evaluate(id => window.merchant.status(id), orders.lost), { status: 'pending' });
        assert.deepEqual(await page.evaluate(() => window.lab.effects.resumed), []);
        if (decision === 'close') {
          await page.evaluate(() => window.lab.revoke());
          await page.locator('#choice').waitFor({ state: 'hidden' });
          assert.equal((await partner.evaluate(() => window.payment)).value, undefined);
        } else {
          const retry = await decide(page, 'resume', decision === 'resume');
          assert.deepEqual(retry, approved);
          const expected = decision === 'resume' ? 'included' : 'unknown';
          assert.equal((await partner.evaluate(() => window.payment)).value.status, expected);
          assert.equal((await partner.evaluate(id => window.merchant.pay(id), orders.lost)).status, expected);
        }
        const effects = await page.evaluate(() => window.lab.effects);
        assert.deepEqual(effects.authorizations, [approved.review.id]);
        assert.deepEqual(effects.resumed, decision === 'resume' ? [approved.review.id] : []);
        assert.equal(await page.evaluate(() => window.lab.observedOnChain()), decision === 'resume' ? 1 : 0);
      }));
    }
    await subtest(t, 'a reload after submission recovers the original order without another approval', async () => fresh(async page => {
      const first = await start(page, origins);
      await page.getByRole('button', { name: 'Share Miden address' }).click();
      await beginConnect(first.partner); await first.partner.evaluate(() => window.answer);
      await page.evaluate(() => window.lab.loseNextResponse());
      await beginPay(first.partner, orders.lost);
      await decide(page, 'payment', true);
      await page.waitForFunction(() => window.lab.observedOnChain() === 1);
      const reopened = await start(page, origins);
      await page.getByRole('button', { name: 'Share Miden address' }).click();
      await beginConnect(reopened.partner); await reopened.partner.evaluate(() => window.answer);
      const result = await reopened.partner.evaluate(id => window.merchant.status(id), orders.lost);
      assert.deepEqual(result, { status: 'included', txId: '0x' + (500).toString(16).padStart(64, '0'), block: 29 });
      assert.deepEqual(await reopened.partner.evaluate(id => window.merchant.pay(id), orders.lost), result);
      assert.deepEqual(await page.evaluate(() => window.lab.effects.prepares), []);
      assert.deepEqual(await page.evaluate(() => window.lab.effects.prompts), []);
      assert.equal(await page.evaluate(() => window.lab.observedOnChain()), 1);
      // The user explicitly grants a second merchant this account's address, not the first one's receipts.
      const other = await start(page, { host: origins.host, merchant: origins.third, third: origins.merchant });
      await page.getByRole('button', { name: 'Share Miden address' }).click();
      await beginConnect(other.partner); await other.partner.evaluate(() => window.answer);
      assert.deepEqual(await other.partner.evaluate(id => window.merchant.status(id), orders.lost), { status: 'unknown' });

    }));
    for (const cause of ['revoke', 'navigate']) {
      await subtest(t, cause + ' before approval disposes the pending review', async () => fresh(async page => {
        const { partner } = await start(page, origins);
        await page.getByRole('button', { name: 'Share Miden address' }).click();
        await beginConnect(partner); await partner.evaluate(() => window.answer);
        await beginPay(partner, orders.pending);
        await page.locator('#choice[data-kind="payment"]').waitFor({ state: 'visible' });
        await page.evaluate(action => window.lab[action](), cause);
        await page.locator('#choice').waitFor({ state: 'hidden' });
        const e = await page.evaluate(() => window.lab.effects);
        assert.equal(e.cancellations.length, 1); assert.equal(e.authorizations.length, 0);
        const reopened = await start(page, origins);
        await page.getByRole('button', { name: 'Share Miden address' }).click();
        await beginConnect(reopened.partner); await reopened.partner.evaluate(() => window.answer);
        await beginPay(reopened.partner, orders.pending);
        const firstStep = await Promise.race([
          page.locator('#choice[data-kind="payment"]').waitFor({ state: 'visible', timeout: 8000 }).then(() => 'review'),
          reopened.partner.evaluate(() => window.payment),
        ]);
        assert.equal(firstStep, 'review');
        await decide(page, 'payment', true);
        assert.equal((await reopened.partner.evaluate(() => window.payment)).value.status, 'included');
      }));
    }
  });
