import assert from 'node:assert/strict';
import test from 'node:test';
import { custom, toHex, type Chain } from 'viem';
import { arbitrumSepolia, baseSepolia, sepolia } from 'viem/chains';
import {
  agglayerRoutes, cctpRoutes, createArcBridge, directArc, epochRoutes, fundingProvider, fundingRoute, parseArcTransfer,
  prepareArcDeposit, testnetRoutes, type FundingRecord, type FundingServices, type FundingSubmission,
} from '../src/index.ts';
import { nearRoutes } from '../src/providers/near/provider.ts';
import { approvalHash, arcFixture, depositHash, proof, recipient, sender } from './arc-fixture.ts';

test('only enabled Testnet receive routes resolve through the demo entry point', async () => {
  assert.equal(new Set(testnetRoutes.map(route => route.id)).size, 10);
  assert.deepEqual(testnetRoutes.map(r => [r.provider, r.chain.id, r.symbol, r.destinationSymbol]), [
    ['xreserve', 5042002, 'USDC', 'USDCx'], ['xreserve', 11155111, 'USDC', 'USDCx'],
    ['xreserve', 84532, 'USDC', 'USDCx'], ['xreserve', 421614, 'USDC', 'USDCx'],
    ['agglayer', 11155111, 'ETH', 'ETH'], ['agglayer', 11155111, 'USDC', 'USDC'],
    ...['USDC', 'DAI', 'USDT', 'WBTC'].map(name => ['epoch', 11155111, name, name]),
  ]);
  assert.equal(new Set([directArc, ...cctpRoutes].map(r => r.faucetId)).size, 1);
  assert.equal(new Set([directArc, ...agglayerRoutes, ...epochRoutes].map(r => r.faucetId)).size, 7);
  for (const route of testnetRoutes) {
    assert.equal(route.chain.testnet, true);
    assert.ok(Object.isFrozen(route));
    assert.ok((await fundingProvider(route.id)).routes.includes(fundingRoute(route.id)));
  }
  for (const route of nearRoutes) await assert.rejects(fundingProvider(route.id));
  await assert.rejects(fundingProvider('https://invalid.example'));
});

test('all Testnet routes validate the Miden account before requesting a quote', async () => {
  const signal = new AbortController().signal;
  const invalid = '0x' + 'f'.repeat(30);
  for (const route of testnetRoutes) {
    const provider = await fundingProvider(route.id, {
      transport: chain => custom({ async request({ method }) {
        assert.equal(method, 'eth_chainId');
        return toHex(chain.id);
      } }, { retryCount: 0 }),
      async fetch() { return assert.fail('Unexpected quote request'); },
    });
    const request = { route: route.id, sender, recipient: invalid, amount: 10n ** BigInt(route.decimals) };
    await assert.rejects(provider.quote(request, signal), /Invalid Miden account ID/, route.id);
  }
});

test('the route catalog owns its immutable network settings without freezing viem exports', () => {
  for (const { chain } of testnetRoutes) {
    const shared = [arbitrumSepolia, baseSepolia, sepolia].find(item => item.id === chain.id);
    if (shared) {
      assert.notEqual(chain, shared);
      assert.notEqual(chain.rpcUrls.default.http, shared.rpcUrls.default.http);
      assert.equal(Object.isFrozen(shared), false);
    }
    assert.ok(Object.isFrozen(chain));
    assert.ok(Object.isFrozen(chain.nativeCurrency));
    assert.ok(Object.isFrozen(chain.rpcUrls.default.http));
    assert.ok(Object.isFrozen(chain.blockExplorers?.default));
  }
});

test('a retained transport chain cannot change the network between review and dispatch', async () => {
  const { services, state } = arcFixture();
  let retained: Chain | undefined;
  const provider = await fundingProvider(directArc.id, {
    transport(chain) { retained = chain; return services.transport; },
  });
  const signal = new AbortController().signal;
  const draft = await provider.quote({ route: directArc.id, sender, recipient, amount: 1_000_000n }, signal);
  assert.equal((await provider.check(draft, signal)).step, 'approve');
  assert.ok(retained);
  assert.equal(Reflect.set(retained, 'id', 1), false);
  assert.equal(Reflect.set(retained.rpcUrls.default.http, '0', 'https://other.invalid'), false);
  state.chain = 1;
  await assert.rejects(provider.submit(draft, 'approve', {
    signal,
    async prepareWallet() { assert.fail('Unexpected wallet request'); },
    async save() { assert.fail('Unexpected write'); },
    async send() { return assert.fail('Unexpected dispatch'); },
  }), /Expected Arc Testnet/);
});

test('a legacy Arc receipt and a new deposit resume through the same provider and owner checks', async () => {
  const { services, state } = arcFixture();
  const provider = await fundingProvider(directArc.id, { transport: () => services.transport });
  const signal = new AbortController().signal;
  const input = { sender, recipient, amount: 1_000_000n, route: directArc.id };
  const draft = await provider.quote(input, signal);
  const old = prepareArcDeposit(input);
  assert.deepEqual(provider.parse(old, input), draft);
  assert.throws(() => provider.parse(draft, { ...input, recipient: sender }));
  assert.throws(() => provider.parse({ ...draft, output: '1' }, input));
  const pending = { ...old, approval: { afterBlock: '10' } };
  const restored = provider.parse(JSON.parse(JSON.stringify(pending)), input);
  assert.ok(Object.isFrozen(restored) && Object.isFrozen(restored.state));
  assert.equal(provider.evidence(restored).depositAttempted, false);
  const lost = provider.parse({ ...old, deposit: { afterBlock: '11' } }, input);
  assert.equal(provider.evidence(lost).depositAttempted, true);
  assert.ok(!('sourceHash' in provider.evidence(lost)));
  const status = await provider.check(restored, signal);
  assert.ok(!('approvalHash' in status));
  assert.equal(status.recoverHash, true);
  assert.equal(status.step, 'pending');
  state.approved = true;
  assert.equal((await provider.check(restored, signal)).step, 'deposit');
});

test('both Arc APIs preserve every saved checkpoint before and after the wallet returns a hash', async () => {
  const { services, state } = arcFixture();
  const legacy = createArcBridge(services);
  const provider = await fundingProvider(directArc.id, { transport: () => services.transport });
  const signal = new AbortController().signal;
  const input = { sender, recipient, amount: 1_000_000n, route: directArc.id };
  let transfer = await provider.quote(input, signal);
  for (const step of ['approve', 'deposit'] as const) {
    const saved: FundingRecord[] = [];
    transfer = await provider.submit(transfer, step, {
      signal,
      async save(next) { saved.push(JSON.parse(JSON.stringify(next))); },
      async prepareWallet() {},
      async send() { return step === 'approve' ? approvalHash : depositHash; },
    });
    assert.equal(saved.length, 2);
    for (const checkpoint of saved) {
      const restored = parseArcTransfer(checkpoint, input);
      assert.deepEqual(provider.parse(restored, input), checkpoint);
      assert.equal((await provider.check(checkpoint, signal)).step, 'pending');
      assert.equal((await legacy.check(restored, signal)).step, step === 'approve' ? 'approving' : 'depositing');
      await assert.rejects(legacy.submit(restored, step, {
        signal, async prepareWallet() { assert.fail(); }, async save() { assert.fail(); }, async send() { return assert.fail(); },
      }), /Check this transfer/);
    }
    state.approved = true;
  }
});

test('both Arc readers reject a mixture of flat and nested checkpoints', async () => {
  const provider = await fundingProvider(directArc.id);
  const input = { sender, recipient, amount: 1_000_000n, route: directArc.id };
  const draft = prepareArcDeposit(input);
  const attempt = { afterBlock: '11', hash: depositHash };
  const wrapped = provider.parse({ ...draft, deposit: attempt }, input);
  for (const bad of [{ ...wrapped, approval: attempt }, { ...wrapped, deposit: attempt }, { ...wrapped, state: [] },
    { ...wrapped, output: '1' }, { ...wrapped, state: { state: wrapped.state } },
    { ...wrapped, state: { deposit: { afterBlock: '-1' } } }]) {
    assert.throws(() => parseArcTransfer(bad, input), /Invalid Arc/);
    assert.throws(() => provider.parse(bad, input), /Invalid Arc/);
  }
});

test('the Arc adapter keeps the original discovery policy and read methods through manual recovery', async () => {
  const { services, state } = arcFixture();
  state.deposited = true;
  const host: FundingServices = {
    discoverArcDeposits: false,
    transport: () => services.transport,
    async fetch() { assert.equal(this, host); return Response.json({ attestations: [proof] }); },
    async getNoteBlock(id) { assert.equal(this, host); return services.getNoteBlock(id); },
  };
  const provider = await fundingProvider(directArc.id, host);
  host.discoverArcDeposits = true;
  host.fetch = async () => assert.fail('Read crossed sessions');
  const signal = new AbortController().signal;
  const draft = prepareArcDeposit({ sender, recipient, amount: 1_000_000n });
  const pending = provider.parse({ ...draft, deposit: { afterBlock: '11' } }, draft);
  const status = await provider.check(pending, signal);
  assert.equal(status.sourceHash, undefined);
  assert.match(status.message, /original Arc hash/);
  const recovered = await provider.check(pending, signal, depositHash);
  assert.equal((await provider.check(recovered.transfer, signal)).step, 'delivered');
});

test('the Arc adapter saves a late wallet reply through the original session callbacks', async () => {
  const { services } = arcFixture();
  const provider = await fundingProvider(directArc.id, { transport: () => services.transport });
  const controller = new AbortController();
  const { signal } = controller;
  let saved = await provider.quote({ route: directArc.id, sender, recipient, amount: 1_000_000n }, signal);
  const host: FundingSubmission = {
    signal,
    async prepareWallet(_, active, call) {
      assert.equal(this, host);
      assert.equal(active, signal);
      assert.equal(call.value, 0n);
    },
    async save(next, previous) {
      assert.equal(this, host);
      assert.deepEqual(previous, saved);
      saved = next;
    },
    async send(_, active) {
      assert.equal(this, host);
      assert.equal(active, signal);
      controller.abort();
      this.signal = new AbortController().signal;
      this.save = async () => assert.fail('A late hash crossed sessions');
      return approvalHash;
    },
  };
  await assert.rejects(provider.submit(saved, 'approve', host), { name: 'AbortError' });
  assert.equal(provider.evidence(saved).approvalHash, approvalHash);
});
