import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { arcRoute, testnetRoutes } from '../src/index.ts';
import { nearRoutes } from '../src/providers/near/provider.ts';
import { agglayerBridge } from '../src/providers/agglayer/provider.ts';
import { arcDomain, executor, handler, messenger, spender } from '../src/providers/cctp/terms.ts';

const root = process.argv[2];
if (!root) throw new Error('Provide the path to a bridge-portal checkout.');
function read(name) {
  return JSON.parse(readFileSync(join(root, 'src/config', name + '.json'), 'utf8'));
}
const wallet = read('wallet-config/testnet').document;
const chains = wallet.supportedEvmChains;
const arc = chains['arc-testnet'].bridges.usdcx;
assert.equal(arc.deposit.xReserve, arcRoute.xReserve);
assert.equal(arc.domain, arcDomain);
assert.equal(arc.executor.address, executor);
assert.equal(arc.executor.handler, handler);
assert.equal(wallet['bridge-providers'].usdcx.midenDomain, arcRoute.midenDomain);
assert.equal(chains.sepolia.bridges.agglayer.contractAddress, agglayerBridge);
const inbound = read('wallet-config/token-connections').testnet.filter(row => row.routes?.receive && !row.disabled);
assert.equal(inbound.length, testnetRoutes.length);
const unmatched = new Set(testnetRoutes);
for (const { provider, evm, miden } of inbound) {
  const { chainId, bridges } = chains[evm.network];
  const bridge = bridges[provider === 'xreserve' ? 'usdcx' : provider];
  assert.equal(bridge.depositEnabled, true);
  const matches = testnetRoutes.filter(r => r.provider === provider && r.chain.id === chainId && r.symbol === evm.symbol);
  assert.equal(matches.length, 1, provider + ' ' + evm.network + ' ' + evm.symbol);
  const [route] = matches;
  assert.ok(unmatched.delete(route), 'Repeated receive route ' + route.id);
  assert.deepEqual([route.token?.toLowerCase(), route.decimals, route.destinationSymbol, route.destinationDecimals, route.faucetId],
    [evm.address?.toLowerCase(), evm.decimals, miden.symbol, miden.decimals, miden.faucetId], route.id);
  if (bridge.deposit?.route === 'executor') {
    assert.equal(route.domain, bridge.domain);
    assert.equal(messenger, bridge.deposit.tokenMessenger);
    assert.equal(spender, bridge.deposit.tokenMessengerWithFees);
  }
}
const mainnet = read('near/mainnet').routes.filter(row => row.receiveId);
assert.equal(mainnet.length, nearRoutes.length);
const byId = new Map(nearRoutes.map(route => [route.id, route]));
// The portal lists NEAR in the outbound direction and pairs it with receiveId.
for (const { receiveId, destination: from, source: to } of mainnet) {
  const route = byId.get(receiveId);
  byId.delete(receiveId);
  assert.ok(route, receiveId);
  assert.deepEqual([route.network, route.symbol, route.decimals, route.originAsset, route.token ?? route.contractId ?? route.mint,
    route.destinationSymbol, route.destinationDecimals, route.faucetId, route.destinationAsset],
    [from.network, from.symbol, from.decimals, from.assetId, from.address ?? from.contractId ?? from.mint,
      to.symbol, to.decimals, to.faucetId, to.assetId], receiveId);
}
console.log(inbound.length + ' Testnet and ' + mainnet.length + ' NEAR mainnet routes match the portal.');
