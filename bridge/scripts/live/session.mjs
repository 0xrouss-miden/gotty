import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { build, preview } from 'vite';
import { createWalletClient, erc20Abi, decodeFunctionData, http, isAddressEqual, keccak256, parseAbi, zeroAddress } from 'viem';
import { directArc, arcRoute, fundingProvider, testnetRoutes } from '@gotty/bridge';
import { agglayerBridge } from '@gotty/bridge/agglayer';
import { arcCall } from '../../dist/providers/arc/terms.js';
import { callFor, spender as circleSpender } from '../../dist/providers/cctp/terms.js';
import { walletCall } from '../../dist/providers/epoch/chain.js';
import { compact } from '../../dist/providers/epoch/intent.js';

const identity = ['GuardianKeyDiscovery', 'GuardianLookup', 'GuardianRequest', 'GuardianSession'];
const miden = 'https://rpc.testnet.miden.io';
const allowed = new Set([miden, 'https://guardian-testnet.openzeppelin.com', 'https://tx-prover.testnet.miden.io',
  'https://testnet-dev.epochprotocol.xyz', 'https://iris-api-sandbox.circle.com', 'https://xreserve-api-testnet.circle.com',
  ...testnetRoutes.map(route => new URL(route.chain.rpcUrls.default.http[0]).origin)]);

function spender(route) {
  if (route.id === directArc.id) return arcRoute.xReserve;
  if (route.provider === 'agglayer') return agglayerBridge;
  return route.provider === 'epoch' ? compact : circleSpender;
}

// Rebuild the deposit from the pinned test route and the selected account
// pair in Node before letting the disposable wallet sign the browser call.
export async function checkDeposit({ route, amount, fee, output }, call, input, owner) {
  const provider = await fundingProvider(route.id);
  const record = provider.parse(input, owner);
  assert.ok(record.route === route.id && BigInt(record.amount) === amount && BigInt(record.output) === output);
  assert.equal(BigInt(provider.evidence(record).forwardingFee ?? 0), fee);
  if (route.id === directArc.id) assert.equal(call.data, arcCall(record, 'deposit').data);
  else if (route.provider === 'xreserve') assert.equal(call.data, callFor(record, 'deposit').data);
  else if (route.provider === 'epoch') assert.equal(call.data, walletCall(record, 'deposit').data);
  else {
    const abi = parseAbi(['function bridgeAsset(uint32,address,uint256,address,bool,bytes) payable']);
    const { args } = decodeFunctionData({ abi, data: call.data });
    const destination = '0x00000000' + owner.recipient.slice(2) + '00';
    assert.deepEqual([args[0], args[1].toLowerCase(), args[2], args[3].toLowerCase(), args[4], args[5]],
      [73, destination, amount, route.token ?? zeroAddress, true, '0x']);
  }
}

// Both the local and embedded fixtures check the exact call before prompting.
export async function checkSource(account, action, call, input, recipient) {
  const { route, amount, fee, step } = action;
  const { chain } = route;
  assert.ok(testnetRoutes.includes(route) && chain.testnet && chain.id === call.chainId);
  assert.ok(isAddressEqual(account.address, call.from));
  assert.equal(call.value, route.token ? 0n : amount);
  assert.ok(isAddressEqual(call.to, step === 'approve' ? route.token : spender(route)));
  if (step === 'approve') {
    const { functionName, args } = decodeFunctionData({ abi: erc20Abi, data: call.data });
    assert.equal(functionName, 'approve');
    assert.ok(isAddressEqual(args[0], spender(route)));
    assert.equal(args[1], amount + fee);
  } else {
    assert.equal(step, 'deposit');
    await checkDeposit(action, call, input, { sender: account.address, recipient });
  }
}

async function signSource(account, route, call) {
  const { chain } = route;
  const evm = createWalletClient({ account, chain, transport: http(undefined, { retryCount: 0 }) });
  assert.equal(await evm.getChainId(), chain.id);
  const request = await evm.prepareTransactionRequest({
    account, chain, to: call.to, data: call.data, value: call.value, type: 'eip1559',
  });
  assert.ok(request.gas * request.maxFeePerGas <= (route.id === directArc.id ? 10n ** 18n : 10n ** 16n));
  const signed = await account.signTransaction({ ...request, chainId: chain.id });
  return { hash: keccak256(signed), send: () => evm.sendRawTransaction({ serializedTransaction: signed }) };
}

export async function launch(account) {
  const dir = await mkdtemp(join(tmpdir(), 'gotty-live-bridge-'));
  let app, context;
  const close = async () => {
    try { await context?.close(); }
    finally {
      try { await app?.close(); }
      finally { await rm(dir, { recursive: true, force: true }); }
    }
  };
  try {
    const input = fileURLToPath(new URL('browser.mjs', import.meta.url));
    const config = { configFile: false, envDir: false, envPrefix: 'GOTTY_LIVE_TEST_', publicDir: false, logLevel: 'error' };
    await build({ ...config, worker: { format: 'es' }, resolve: { dedupe: ['@miden-sdk/miden-sdk', '@gotty/miden'] },
      build: { target: 'esnext', outDir: dir, rollupOptions: { input, output: { entryFileNames: 'check.js' } } } });
    await writeFile(join(dir, 'index.html'), '<!doctype html><script type="module" src="/check.js"></script>');
    app = await preview({ ...config, build: { outDir: dir }, preview: { host: '127.0.0.1', port: 0 } });
    const origin = app.resolvedUrls.local[0];
    context = await chromium.launchPersistentContext('', { channel: 'chrome', headless: true, serviceWorkers: 'block' });
    const page = await context.newPage();
    return await attachSession({ page, origin, account, close });
  } catch (error) {
    await close();
    throw error;
  }
}

export async function attachSession({ page, origin, account, close, embedded }) {
  const counts = { sourceSigns: 0, broadcasts: 0, claims: 0, submissions: 0, reloads: 0 };
  let active, signed, claim, owner, lastHash;
  const local = frame => frame === page.mainFrame() && frame.url() === origin;
  const bind = (name, fn) => page.exposeBinding(name, async ({ frame }, ...args) => {
    assert.ok(local(frame));
    try { return await fn(...args); }
    catch { throw new Error('Rejected test action ' + name); }
  });
  // The sandbox runner already serves an isolated bundle and needs Dynamic's
  // own authentication endpoints. Intercept only Miden submissions there.
  await page.route(embedded ? miden + '/**' : '**/*', async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin === new URL(origin).origin) return route.continue();
    if (!allowed.has(url.origin)) return route.abort();
    if (url.origin === miden && request.method() === 'POST' && url.pathname.includes('/Submit')) {
      if (!claim?.signed || !claim.tx || claim.sent) return route.abort();
      claim.sent = true;
      counts.submissions++;
      // Relay the original once and intentionally lose just the answer.
      try {
        const reply = await route.fetch({ maxRetries: 0, maxRedirects: 0, timeout: 90000 });
        claim.submitted = reply.ok();
      } finally { await route.abort('failed'); }
      return;
    }
    return route.continue();
  });
  await bind('testReview', (proposal, fee) => {
    assert.ok(active?.step === 'claim' && !claim && fee >= 0n && fee <= (embedded?.claimFeeLimit ?? 100_000n));
    claim = { proposal, fee };
  });
  await bind('testCheckpoint', (proposal, tx) => {
    assert.ok(active?.step === 'claim' && claim?.proposal === proposal);
    if (tx) {
      assert.ok(claim.signed && (!claim.tx || claim.tx === tx));
      claim.tx = tx;
    } else claim.saved = true;
  });
  await bind('testSignature', data => {
    if (data.primaryType === 'MidenTransaction') {
      assert.ok(active?.step === 'claim' && claim?.saved && !claim.signed);
      assert.equal(data.message.txSummaryHash.toLowerCase(), claim.proposal.toLowerCase());
      claim.signed = true;
      counts.claims++;
    } else assert.ok(identity.includes(data.primaryType));
    if (!embedded) return account.signTypedData(data);
  });
  await bind('testSignSource', async (call, input) => {
    assert.ok(active && !signed && !active.requested);
    active.requested = true;
    await checkSource(account, active, call, input, owner);
    if (embedded) return embedded.checkTerms(active);
    signed = await signSource(account, active.route, call);
    counts.sourceSigns++;
    return signed.hash;
  });
  await bind('testBroadcast', async hash => {
    if (embedded) {
      assert.ok(active?.requested && !lastHash && !signed);
      embedded.checkHash(active.step, hash);
      counts.sourceSigns++;
      lastHash = hash;
      return;
    }
    assert.ok(active && signed?.hash === hash);
    const send = signed.send;
    signed = undefined;
    counts.broadcasts++;
    const result = await send();
    assert.equal(result.toLowerCase(), hash);
    lastHash = hash;
    return result;
  });

  const call = (name, input) => page.evaluate(([name, value]) => window.testnet[name](value), [name, input]);
  const connect = async () => {
    if (owner) { await page.reload(); counts.reloads++; }
    else if (!embedded) await page.goto(origin);
    await page.waitForFunction(() => window.testnet !== undefined);
    if (owner && embedded) await embedded.restore();
    const state = await call('connect', account.address);
    if (owner) assert.ok(state.id === owner && state.restored);
    owner = state.id;
    return state;
  };
  async function perform(action) {
    assert.ok(!active);
    embedded?.begin(action);
    active = { ...action };
    lastHash = undefined;
    try {
      if (action.step === 'claim') {
        await call('claim', { amount: action.output, faucet: action.route.faucetId, note: action.note, settlement: action.settlement });
        assert.ok(claim?.submitted && claim.tx);
        return { txId: claim.tx, fee: claim.fee };
      }
      await call('submit', { ...action, route: action.route.id });
      if (action.step !== 'allocate') assert.ok(lastHash);
      if (embedded) counts.broadcasts++;
      return lastHash;
    } finally { active = undefined; embedded?.end(); }
  }
  function complete(txId) {
    assert.ok(!active && claim?.submitted && claim.tx === txId);
    if (embedded) console.log('Verified the recovered Miden transaction', txId);
    claim = undefined;
  }
  async function verifyPanel({ source, included, txId, settlement }) {
    await call('showPanel');
    try {
      const deposit = page.getByRole('link', { name: 'View deposit' });
      await deposit.waitFor({ timeout: 45_000 });
      assert.ok((await deposit.getAttribute('href')).endsWith('/tx/' + source.toLowerCase()));
      if (included || settlement) {
        const name = settlement ? 'View Miden transaction' : 'Block ' + included;
        const link = page.getByRole('link', { name });
        await link.waitFor({ timeout: 45_000 });
        assert.ok((await link.getAttribute('href')).endsWith('/tx/' + (settlement ?? txId)));
        assert.equal(await page.getByRole('button', { name: 'Review claim' }).count(), 0);
      }
    } finally { await call('hidePanel'); }
  }
  return { close, connect, perform, counts, call, complete, verifyPanel };
}
