import assert from 'node:assert/strict';
import { erc20Abi, isAddressEqual, parseAbi, parseEventLogs } from 'viem';
import { sepolia } from 'viem/chains';
import { epochRoutes } from '@gotty/bridge';
import { walletCall } from '../../dist/providers/epoch/chain.js';
import { compact, lockId, typehash } from '../../dist/providers/epoch/intent.js';
import { logsAt } from '../../dist/core/source-receipt.js';
import { canonicalHash, isHash, isTransactionHash } from '../../dist/core/validation.js';

const route = epochRoutes.find(r => r.symbol === 'USDC');
const amount = 10n ** 18n;
const abi = parseAbi([
  'event CompactRegistered(address indexed sponsor, bytes32 claimHash, bytes32 typehash)',
  'function balanceOf(address owner, uint256 id) view returns (uint256)',
  'function getForcedWithdrawalStatus(address account, uint256 id) view returns (uint8, uint256)',
]);

async function confirmed(chain, hash) {
  const [tx, receipt] = await Promise.all([chain.getTransaction({ hash }), chain.getTransactionReceipt({ hash })]);
  assert.equal(receipt.status, 'success');
  assert.equal(canonicalHash(receipt.transactionHash), hash);
  assert.equal(canonicalHash(tx.hash), hash);
  assert.ok(isAddressEqual(tx.from, receipt.from));
  assert.ok(isAddressEqual(tx.to, compact) && isAddressEqual(receipt.to, compact));
  assert.equal(tx.value, 0n);
  const block = await chain.getBlock({ blockNumber: receipt.blockNumber });
  assert.ok(isHash(block.hash));
  assert.equal(block.number, receipt.blockNumber);
  assert.equal(block.number, tx.blockNumber);
  const blockHash = canonicalHash(block.hash);
  assert.equal(canonicalHash(receipt.blockHash), blockHash);
  assert.equal(canonicalHash(tx.blockHash), blockHash);
  return { tx, receipt, block };
}

function transfer(receipt, from, to) {
  const logs = logsAt(receipt, route.token);
  const events = parseEventLogs({ abi: erc20Abi, eventName: 'Transfer', logs, strict: true });
  assert.equal(events.length, 1);
  const { args } = events[0];
  assert.ok(isAddressEqual(args.from, from) && isAddressEqual(args.to, to));
  assert.equal(args.value, amount);
}

// This checks the disposable one-token test, with no intervening transactions.
// An intent's expiry and any lost replies require the host's own observations.
export async function verifyEpochRefund(chain, input) {
  assert.ok(input.length === 3 && input.every(isTransactionHash));
  const hashes = input.map(canonicalHash);
  assert.equal(new Set(hashes).size, 3);
  assert.equal(await chain.getChainId(), sepolia.id);
  const [deposit, recover, withdraw] = await Promise.all(hashes.map(hash => confirmed(chain, hash)));
  assert.ok(deposit.block.number < recover.block.number && recover.block.number < withdraw.block.number);
  const sender = deposit.tx.from;
  const logs = logsAt(deposit.receipt, compact);
  const registrations = parseEventLogs({ abi, eventName: 'CompactRegistered', logs, strict: true });
  assert.equal(registrations.length, 1);
  const { args } = registrations[0];
  assert.ok(isAddressEqual(args.sponsor, sender) && canonicalHash(args.typehash) === canonicalHash(typehash));
  const terms = { route: route.id, sender, amount: String(amount), state: { claimHash: args.claimHash } };
  let nonce = deposit.tx.nonce;
  for (const [action, { tx }] of Object.entries({ deposit, recover, withdraw })) {
    assert.ok(isAddressEqual(tx.from, sender));
    assert.equal(tx.nonce, nonce++);
    assert.equal(tx.input.toLowerCase(), walletCall(terms, action).data.toLowerCase());
  }
  transfer(deposit.receipt, sender, compact);
  transfer(withdraw.receipt, compact, sender);

  const lock = { address: compact, abi, args: [sender, lockId(route.token)] };
  const [mode, ready] = await chain.readContract({ ...lock, functionName: 'getForcedWithdrawalStatus',
    blockNumber: recover.block.number });
  assert.equal(mode, 1);
  assert.equal(ready, recover.block.timestamp + 65n * 60n);
  assert.ok(withdraw.block.timestamp >= ready);
  for (const [blockNumber, locked] of [[deposit.block.number - 1n, 0n], [deposit.block.number, amount],
    [recover.block.number, amount], [withdraw.block.number, 0n]]) {
    const balance = { blockNumber, functionName: 'balanceOf' };
    assert.equal(await chain.readContract({ ...balance, ...lock }), locked);
    assert.equal(await chain.readContract({ ...balance, address: route.token, abi: erc20Abi, args: [sender] }), amount - locked);
  }
  assert.equal(await chain.readContract({ address: route.token, abi: erc20Abi, functionName: 'allowance',
    args: [sender, compact], blockNumber: withdraw.block.number }), 0n);
  return [deposit, recover, withdraw].map(({ block }) => block.number);
}
