import assert from 'node:assert/strict';
import test from 'node:test';
import { custom, toHex } from 'viem';
import { arbitrumSepolia, baseSepolia, sepolia } from 'viem/chains';
import {
  agglayerRoutes, cctpRoutes, directArc, epochRoutes, fundingProvider, fundingRoute, testnetRoutes, type FundingChain,
} from '../src/index.ts';
import { nearRoutes } from '../src/providers/near/provider.ts';
import { arcFixture, recipient, sender } from './arc-fixture.ts';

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
    const { routes } = await fundingProvider(route.id);
    assert.ok(Object.isFrozen(routes), route.id);
    assert.ok(routes.includes(fundingRoute(route.id)));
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

test('Circle and Agglayer enforce the asset limit in Miden base units', async () => {
  const maximum = 9_223_372_034_707_292_160n;
  for (const route of [directArc, ...cctpRoutes, ...agglayerRoutes]) {
    const provider = await fundingProvider(route.id);
    const scale = 10n ** BigInt(route.decimals - route.destinationDecimals);
    const state = route === directArc ? {} : route.provider === 'agglayer' ? null :
      { signedQuote: '0x01', fee: '1', expiry: { mode: 'BLOCK_NUMBER', expiresAtBlock: 100 } };
    const transfer = (output: bigint) => ({
      route: route.id, sender, recipient, amount: String(output * scale), output: String(output), state,
    });
    const owner = { sender, recipient };
    assert.equal(provider.parse(transfer(maximum), owner).output, String(maximum), route.id);
    assert.throws(() => provider.parse(transfer(maximum + 1n), owner), /positive USDC amount|asset limit/, route.id);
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
    assert.throws(() => {
      // @ts-expect-error A route's native currency is fixed, including its precision.
      chain.nativeCurrency.decimals = 6;
    }, TypeError);
    if (chain.id === baseSepolia.id) {
      const formatter = chain.formatters?.transaction;
      assert.ok(formatter && typeof formatter.format === 'function');
      assert.throws(() => {
        // @ts-expect-error The format function stays callable but cannot be replaced.
        formatter.format = () => ({});
      }, TypeError);
    }
  }
});

test('a retained transport chain cannot change the network between review and dispatch', async () => {
  const { services, state } = arcFixture();
  let retained: FundingChain | undefined;
  const provider = await fundingProvider(directArc.id, {
    transport(chain) {
      retained = chain;
      assert.throws(() => {
        // @ts-expect-error Transports receive the same pinned network as the catalog.
        chain.id = 1;
      }, TypeError);
      return services.transport;
    },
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
