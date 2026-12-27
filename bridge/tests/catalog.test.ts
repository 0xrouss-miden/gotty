import assert from 'node:assert/strict';
import test from 'node:test';
import { agglayerRoutes, cctpRoutes, directArc, epochRoutes, fundingProvider, fundingRoute, prepareArcDeposit, testnetRoutes } from '../src/index.ts';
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
    assert.ok((await fundingProvider(route.id)).routes.includes(fundingRoute(route.id)));
  }
  for (const route of nearRoutes) await assert.rejects(fundingProvider(route.id));
  await assert.rejects(fundingProvider('https://invalid.example'));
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
  assert.equal(provider.evidence(lost).sourceHash, undefined);
  const status = await provider.check(restored, signal);
  assert.equal(status.recoverHash, true);
  assert.equal(status.step, 'pending');
  state.approved = true;
  assert.equal((await provider.check(restored, signal)).step, 'deposit');
});
