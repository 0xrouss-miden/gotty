import assert from 'node:assert/strict';
import test from 'node:test';
import { createPublicClient, encodeEventTopics, erc20Abi, zeroAddress } from 'viem';
import { epochRoutes } from '@gotty/bridge';
import { verifyEpochRefund } from '../scripts/live/refund-receipts.mjs';
import { amount, compact, fixture, sender, word } from './epoch-fixture.ts';

// Fill in block history and the inbound ERC-20 transfer omitted by the provider fixture.
async function history() {
  const { begin, state, submit, services } = fixture();
  const draft = await begin();
  state.allowance = amount;
  await submit('deposit');
  state.block++;
  state.lock = amount;
  state.timestamp = draft.state.expires;
  await submit('recover');
  state.block++;
  state.withdrawal = 2;
  state.timestamp += 3900;
  await submit('withdraw');
  state.block++;
  state.txs[0].logs.push({ address: epochRoutes[0].token, data: word(amount),
    topics: encodeEventTopics({ abi: erc20Abi, eventName: 'Transfer', args: { from: sender, to: compact } }) });

  const rpc = createPublicClient({ transport: services.transport() });
  state.txs.forEach((tx, i) => { tx.hash = word(0xab + i); });
  const hashes = state.txs.map(tx => tx.hash);
  const blocks = new Map(state.txs.map(({ block }, index) => [BigInt(block), {
    number: BigInt(block), hash: word(block), timestamp: [100n, 1400n, 5300n][index],
  }]));
  const chain = {
    getChainId: rpc.getChainId,
    getTransactionReceipt: rpc.getTransactionReceipt,
    async getTransaction({ hash }) {
      return { ...await rpc.getTransaction({ hash }), nonce: hashes.indexOf(hash) };
    },
    getBlock: ({ blockNumber }) => blocks.get(blockNumber),
    readContract({ functionName, address, blockNumber }) {
      if (functionName === 'getForcedWithdrawalStatus') return [1, 5300n];
      if (functionName === 'allowance') return 0n;
      const locked = blockNumber === 101n || blockNumber === 102n;
      return locked === (address === compact) ? amount : 0n;
    },
  };
  return { chain, hashes, blocks, state };
}

test('Sepolia refund verification accepts alternate hex casing but rejects changed transaction or block bytes', async () => {
  const { chain, hashes } = await history();
  const upper = hash => '0x' + hash.slice(2).toUpperCase();
  const mixed = {
    ...chain,
    async getTransactionReceipt(query) {
      const receipt = await chain.getTransactionReceipt(query);
      return { ...receipt, transactionHash: upper(receipt.transactionHash), blockHash: receipt.blockHash.toUpperCase() };
    },
    async getTransaction(query) {
      const tx = await chain.getTransaction(query);
      return { ...tx, hash: upper(tx.hash), blockHash: tx.blockHash.toUpperCase(), input: upper(tx.input) };
    },
  };
  assert.deepEqual(await verifyEpochRefund(mixed, hashes.map(hash => hash.toUpperCase())), [101n, 102n, 103n]);
  for (const [method, key] of [['getTransactionReceipt', 'transactionHash'], ['getTransaction', 'hash'],
    ['getTransactionReceipt', 'blockHash'], ['getTransaction', 'blockHash'], ['getTransaction', 'input']]) {
    await assert.rejects(verifyEpochRefund({ ...mixed, [method]: async query =>
      ({ ...await mixed[method](query), [key]: word(0xff) }) }, hashes), { code: 'ERR_ASSERTION' });
  }
});

test('Sepolia receipt check binds the three transactions, registration, delay and balances', async () => {
  const { chain, hashes, blocks, state } = await history();
  assert.deepEqual(await verifyEpochRefund(chain, hashes), [101n, 102n, 103n]);
  await assert.rejects(verifyEpochRefund(chain, hashes.toReversed()));
  await assert.rejects(verifyEpochRefund(chain, [hashes[0], hashes[1], hashes[1].toUpperCase()]));
  await assert.rejects(verifyEpochRefund(chain, [hashes[0], hashes[1], word(0)]), { code: 'ERR_ASSERTION' });
  await assert.rejects(verifyEpochRefund({ ...chain, getChainId: () => 1 }, hashes));
  await assert.rejects(verifyEpochRefund({ ...chain, getTransaction: async q =>
    q.hash === hashes[2] ? { ...await chain.getTransaction(q), nonce: 3 } : chain.getTransaction(q) }, hashes));
  await assert.rejects(verifyEpochRefund({ ...chain, getTransaction: async q =>
    q.hash === hashes[2] ? { ...await chain.getTransaction(q), from: zeroAddress } : chain.getTransaction(q) }, hashes));
  await assert.rejects(verifyEpochRefund({ ...chain, readContract: q =>
    q.functionName === 'allowance' ? 1n : chain.readContract(q) }, hashes));
  await assert.rejects(verifyEpochRefund({ ...chain, readContract: q =>
    q.address === compact && q.blockNumber === 103n ? amount : chain.readContract(q) }, hashes));
  blocks.get(103n).timestamp--;
  await assert.rejects(verifyEpochRefund(chain, hashes));
  blocks.get(103n).timestamp++;
  state.txs[2].logs[0].address = zeroAddress;
  await assert.rejects(verifyEpochRefund(chain, hashes));
  state.txs[2].logs[0].address = epochRoutes[0].token;
  state.txs[0].logs.shift();
  await assert.rejects(verifyEpochRefund(chain, hashes));
});
