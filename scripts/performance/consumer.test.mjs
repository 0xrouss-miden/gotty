import assert from 'node:assert/strict';
import { mkdtemp, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { build, preview } from 'vite';
import { consumerProject, installConsumer, launchChrome, subtest } from '../../sdk/tests/browser/consumer.mjs';

// Bytes per independent production build. Leave roughly 5–10% for minifier and
// dependency changes. An entry without lazy code must keep that cost at zero.
const consumers = [
  { path: '', imports: 'connectMiden,fromEip1193',
    initialJS: 24_500, initialGzip: 9_900, deferredJS: 1_020_000, deferredGzip: 280_000, workersJS: 1_550_000 },
  { path: '/operations', imports: 'waitForInclusion', initialJS: 5_000, initialGzip: 2_150 },
  // Vite emits host assets while traversing the shared barrel, even when it
  // removes all host JS. The frame must never request these orphan assets.
  { path: '/dapp', imports: 'connectPaymentHost', initialJS: 23_500, initialGzip: 8_000, workersJS: 975_000 },
  { path: '/wallet-adapter', imports: 'GottyWalletAdapter',
    initialJS: 38_000, initialGzip: 13_000, deferredJS: 570_000, deferredGzip: 125_000, workersJS: 975_000 },
  { path: '/miden/amount', imports: 'parseAmount,formatAmount', initialJS: 1_000, initialGzip: 650 },
];

const sum = (items, size) => items.reduce((total, item) => total + size(item), 0);
const bytes = chunk => Buffer.byteLength(chunk.code);
const gzip = chunk => gzipSync(chunk.code).byteLength;

async function bundle(dir, { path, imports }) {
  const entry = join(dir, 'consumer.js');
  await writeFile(entry, `import {${imports}} from "@gotty/miden${path}";globalThis.gottySample={${imports}};`);
  const { output } = await build({
    root: dir, configFile: false, logLevel: 'warn', worker: { format: 'es' },
    resolve: { dedupe: ['@miden-sdk/miden-sdk'] }, build: { target: 'esnext', rollupOptions: { input: entry } },
  });
  const chunks = new Map(output.filter(item => item.type === 'chunk').map(chunk => [chunk.fileName, chunk]));
  const entries = [...chunks.values()].filter(chunk => chunk.isEntry);
  assert.equal(entries.length, 1);
  const initial = new Set(entries);
  for (const chunk of initial) {
    for (const id of chunk.imports) {
      assert.ok(chunks.has(id), 'Missing static dependency ' + id);
      initial.add(chunks.get(id));
    }
    assert.ok(!chunk.moduleIds.some(id => /\/(?:@miden-sdk\/miden-sdk|@openzeppelin)\//.test(id)),
      'Initial JS includes the Miden or Guardian runtime');
  }
  const deferred = [...chunks.values()].filter(chunk => !initial.has(chunk));
  const assets = output.filter(item => item.type === 'asset');
  const wasm = assets.filter(item => item.fileName.endsWith('.wasm'));
  const workers = assets.filter(item => item.fileName.endsWith('.js'));
  assert.equal(assets.length, wasm.length + workers.length, 'Unmeasured consumer asset');
  if (path === '/dapp') assert.ok(wasm.length <= 1, 'Duplicate host WASM');
  else assert.equal(wasm.length, path === '' || path === '/wallet-adapter' ? 1 : 0);
  const sizes = {
    initialJS: sum([...initial], bytes), initialGzip: sum([...initial], gzip),
    deferredJS: sum(deferred, bytes), deferredGzip: sum(deferred, gzip),
    workersJS: sum(workers, worker => Buffer.byteLength(worker.source)),
    wasm: sum(wasm, asset => asset.source.byteLength),
  };
  await writeFile(join(dir, 'dist/index.html'),
    `<!doctype html><link rel="icon" href="data:,"><script type="module" src="/${entries[0].fileName}"></script>`);
  return { sizes, initial: [...initial].map(chunk => chunk.fileName).sort(), chunks, wasm: wasm[0]?.fileName };
}

// Stop at the first key-discovery prompt. No key, account lookup or external
// request is needed to exercise the real Guardian import and WASM startup.
async function declineDiscovery() {
  const { connectMiden, fromEip1193 } = globalThis.gottySample;
  const methods = [];
  const address = '0x' + '1'.repeat(40);
  const wallet = fromEip1193({ address, provider: {
    async request({ method, params }) {
      methods.push(method);
      if (method === 'eth_accounts') return [address];
      if (method === 'eth_signTypedData_v4' && JSON.parse(params[1]).primaryType === 'GuardianKeyDiscovery') {
        throw Object.assign(new Error('Declined'), { code: 4001 });
      }
      throw new Error('Unexpected wallet request');
    },
  } });
  const start = performance.now();
  try { await connectMiden({ wallet, signal: new AbortController().signal }); }
  catch (error) {
    if (error.code !== 'wallet_request_rejected') throw error;
    return { methods, ms: Number((performance.now() - start).toFixed(2)) };
  }
  throw new Error('A declined wallet request opened a session');
}

// A returning host login can still have a public hint after the provider has disconnected.
// Install a legacy hint on this isolated origin. The account read must stop before key validation.
async function revokedLogin() {
  const { connectMiden, fromEip1193 } = globalThis.gottySample;
  const address = '0x' + '1'.repeat(40);
  const reconnect = { profile: 'fixture', session: 'reload' };
  const network = { guardianUrl: 'https://guardian-testnet.openzeppelin.com', rpcUrl: 'https://rpc.invalid',
    tokenId: 'mtst1apxtmjhlua0s5vt5sg3ymtnyxclasaf0', proverUrl: 'https://prover.invalid' };
  const fields = [reconnect.profile, address, network.guardianUrl, network.rpcUrl, network.tokenId, network.proverUrl, ''];
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(fields)));
  const key = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
  localStorage.setItem('gotty:reconnect:1:' + key, JSON.stringify({
    publicKey: '0x02' + '22'.repeat(32), accountId: '0x' + '33'.repeat(15),
  }));
  const methods = [];
  const wallet = fromEip1193({ address, provider: { async request({ method }) { methods.push(method); return []; } } });
  const start = performance.now();
  try { await connectMiden({ wallet, network, reconnect, signal: new AbortController().signal }); }
  catch (error) {
    if (error.name !== 'AbortError') throw error;
    return { methods, ms: Number((performance.now() - start).toFixed(2)) };
  }
  throw new Error('A revoked wallet opened a session');
}

async function sample(browser, origin, consumer, graph, revoked = false) {
  const page = await browser.newPage({ serviceWorkers: 'block' });
  const requests = [];
  try {
    await page.context().route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) {
        requests.push('external');
        return route.abort();
      }
      if (url.pathname !== '/') requests.push(url.pathname.slice(1));
      return route.continue();
    });
    await page.goto(origin);
    const ready = await page.evaluate(() => ({
      ms: Number(performance.now().toFixed(2)), imports: Object.keys(globalThis.gottySample).sort(),
    }));
    assert.deepEqual(ready.imports, consumer.imports.split(',').sort());
    assert.deepEqual(requests.slice().sort(), graph.initial, 'Only static JS should load before connection');
    const startup = { initialRequests: requests.length, readyMs: ready.ms };
    if (consumer.path) return startup;
    if (revoked) {
      const refused = await page.evaluate(revokedLogin);
      assert.deepEqual(refused.methods, ['eth_accounts']);
      const js = requests.filter(name => graph.chunks.has(name));
      const wasmRequests = requests.filter(name => name === graph.wasm).length;
      assert.equal(requests.length, js.length + wasmRequests, 'Unexpected request during wallet access check');
      return { ms: refused.ms, jsRequests: js.length, jsBytes: sum(js, name => bytes(graph.chunks.get(name))),
        wasmRequests, runtimeChunks: js.filter(name => graph.chunks.get(name).moduleIds.some(id =>
          /\/(?:@miden-sdk\/miden-sdk|@openzeppelin)\//.test(id))).length };
    }
    const first = await page.evaluate(declineDiscovery);
    assert.deepEqual(first.methods, ['eth_accounts', 'eth_signTypedData_v4']);
    const cold = requests.slice();
    const retry = await page.evaluate(declineDiscovery);
    assert.deepEqual(retry.methods, first.methods);
    assert.deepEqual(requests, cold, 'Retry should reuse all runtime assets');
    assert.equal(cold.filter(name => name === graph.wasm).length, 1, 'Expected one WASM request on connection');
    const js = cold.filter(name => name !== graph.wasm);
    assert.ok(js.every(name => graph.chunks.has(name)), 'An unexpected resource or worker loaded during discovery');
    return {
      ...startup, discoveryMs: first.ms, retryMs: retry.ms,
      throughDiscoveryJS: sum(js, name => bytes(graph.chunks.get(name))),
      deferredRequests: js.length - startup.initialRequests, wasmRequests: cold.length - js.length,
      retryRequests: requests.length - cold.length,
    };
  } finally { await page.close(); }
}

function budget(actual, limits) {
  for (const [metric, value] of Object.entries(actual)) {
    const limit = limits[metric] ?? 0;
    assert.ok(value <= limit, `${metric} measured ${value}, budget ${limit}`);
  }
}

async function measure(t, archive, enforce) {
  const builds = [];
  const { open } = await consumerProject(t, 'gotty-performance-', async (dir, signal) => {
    const tarball = await installConsumer(dir, signal, { archive, dependencies: ['@miden-sdk/miden-wallet-adapter-base@0.19.0'] });
    const archiveBytes = (await stat(tarball)).size;
    t.diagnostic(JSON.stringify({ archiveBytes, enforce }));
    if (enforce) budget({ archiveBytes }, { archiveBytes: 270_000 });
    for (const consumer of consumers) {
      signal.throwIfAborted();
      const root = await mkdtemp(join(dir, 'build-'));
      builds.push({ root, consumer, graph: await bundle(root, consumer) });
    }
  });
  const browser = await open(launchChrome);
  for (const { root, consumer, graph } of builds) {
    await subtest(t, '@gotty/miden' + consumer.path, async check => {
      const server = await preview({ root, configFile: false, logLevel: 'warn', preview: { host: '127.0.0.1', port: 0 } });
      try {
        const origin = new URL(server.resolvedUrls.local[0]).origin;
        const metrics = graph.sizes;
        const samples = [await sample(browser, origin, consumer, graph)];
        if (!consumer.path) {
          // A fresh browser context per sample. Medians and broad loopback
          // ceilings catch stalls without gating CI on minor timing changes.
          for (let i = 1; i < 3; i++) samples.push(await sample(browser, origin, consumer, graph));
          for (const metric of ['readyMs', 'discoveryMs']) metrics[metric] = samples.map(s => s[metric]).sort((a, b) => a - b)[1];
          metrics.throughDiscoveryJS = Math.max(...samples.map(s => s.throughDiscoveryJS));
        }
        const revoked = !consumer.path ? await sample(browser, origin, consumer, graph, true) : undefined;
        check.diagnostic(JSON.stringify({ path: consumer.path || '.', ...metrics, samples, revoked }));
        if (enforce && revoked) {
          assert.equal(revoked.wasmRequests, 0, 'A revoked returning wallet should not download WASM');
          assert.equal(revoked.runtimeChunks, 0, 'Check returning wallet access before loading Guardian or Miden');
        }
        if (enforce) budget(metrics, {
          ...consumer, wasm: 22_500_000, throughDiscoveryJS: 680_000, readyMs: 1_000, discoveryMs: 5_000,
        });
      } finally { await server.close(); }
    });
  }
}

// Optional comparison never turns off the assertions on the current package.
const baseline = process.env.GOTTY_BASELINE_TARBALL;
if (baseline) test('prior package measurements', { timeout: 300_000 }, t => measure(t, baseline, false));
test('installed consumer budgets', { timeout: 300_000 }, t => measure(t, process.env.GOTTY_SDK_TARBALL, true));
