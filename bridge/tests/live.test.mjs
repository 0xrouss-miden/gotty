import assert from 'node:assert/strict';
import test from 'node:test';
import { encodeFunctionData, parseAbi, toHex, zeroAddress, zeroHash } from 'viem';
import { directArc, fundingProvider, testnetRoutes } from '@gotty/bridge';
import { arcCall } from '../dist/providers/arc/terms.js';
import { callFor } from '../dist/providers/cctp/terms.js';
import { walletCall } from '../dist/providers/epoch/chain.js';
import { checkDeposit } from '../scripts/live/session.mjs';
import { testAmount } from '../scripts/live/transfer.mjs';
import { verifySource } from '../scripts/live/verify.mjs';
import { fixture as circle } from './cctp-fixture.ts';
import { fixture as epoch, sender, recipient } from './epoch-fixture.ts';

const signal = new AbortController().signal;

test('the trial verifies the requested transaction even when the wallet and RPC use different hash casing', async t => {
  const hash = '0x' + 'ab'.repeat(32);
  let mined = '0x' + 'AB'.repeat(32);
  const rpc = t.mock.method(globalThis, 'fetch', async (input, init) => {
    const { id, method, params } = await new Request(input, init).json();
    if (method === 'eth_chainId') return Response.json({ id, jsonrpc: '2.0', result: toHex(directArc.chain.id) });
    assert.equal(method, 'eth_getTransactionReceipt');
    assert.deepEqual(params, [hash]);
    return Response.json({ id, jsonrpc: '2.0', result: {
      transactionHash: mined, from: sender, blockNumber: '0x1a', status: '0x1', logs: [],
    } });
  });
  await assert.rejects(verifySource(directArc, sender, zeroHash), { code: 'ERR_ASSERTION' });
  assert.equal(rpc.mock.callCount(), 0);
  assert.equal(await verifySource(directArc, sender, hash), 26n);
  assert.equal(await verifySource(directArc, sender, hash.toUpperCase()), 26n);
  mined = '0x' + 'ac'.repeat(32);
  await assert.rejects(verifySource(directArc, sender, hash), { code: 'ERR_ASSERTION' });
});

async function example(route) {
  const request = { route: route.id, sender, recipient, amount: testAmount(route) };
  if (route.provider === 'epoch') {
    const record = await epoch(route).begin();
    return [record, walletCall(record, 'deposit')];
  }
  if (route.provider === 'xreserve' && route.id !== directArc.id) {
    const record = await circle([0, 6, 3].indexOf(route.domain)).quote();
    return [record, callFor(record, 'deposit')];
  }
  if (route.id === directArc.id) {
    const record = await (await fundingProvider(route.id)).quote(request, signal);
    return [record, arcCall(record, 'deposit')];
  }
  const amount = request.amount;
  const record = { ...request, amount: String(amount), output: String(amount / 10n ** 10n), state: null };
  const abi = parseAbi(['function bridgeAsset(uint32,address,uint256,address,bool,bytes) payable']);
  const destination = '0x00000000' + recipient.slice(2) + '00';
  return [record, { data: encodeFunctionData({ abi, functionName: 'bridgeAsset',
    args: [73, destination, amount, route.token ?? zeroAddress, true, '0x'] }) }];
}

test('disposable wallet checks the exact deposit and recipient before signing on every Testnet route', async () => {
  for (const route of testnetRoutes) {
    const [record, call] = await example(route);
    const fee = route.provider === 'xreserve' && route.id !== directArc.id ? 75_000n : 0n;
    const action = { route, amount: testAmount(route), fee, output: BigInt(record.output) };
    const owner = { sender: record.sender, recipient: record.recipient };
    await checkDeposit(action, call, record, owner);
    await assert.rejects(checkDeposit(action, { data: '0x' }, record, owner));
    await assert.rejects(checkDeposit({ ...action, amount: action.amount + 1n }, call, record, owner));
    await assert.rejects(checkDeposit({ ...action, fee: fee + 1n }, call, record, owner));
    await assert.rejects(checkDeposit(action, call, record, { ...owner, recipient: directArc.faucetId }));
  }
});
