import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FaucetType, MidenClient } from '@miden-sdk/miden-sdk';
import { resolveOperation } from '../src/miden/operation-recovery/chain.ts';
import { readOperationHandle } from '../src/miden/operation-recovery/handle.ts';
import type { OperationHandle } from '../src/miden/operation-recovery/types.ts';
import { transactionIdFromDelta } from '../src/miden/transactions/id.ts';

const proposalId = '0x' + '11'.repeat(32);
const other = '0x' + '22'.repeat(32);
const handle: OperationHandle = {
  version: 1, network: 'testnet', accountId: '0x' + '44'.repeat(15), guardianCommitment: other,
  proposalId, nonce: 2, scanFrom: 50, approvalExpiresAt: 82,
};
const broadcast = { ...handle, txId: '0x' + '33'.repeat(32), txExpiresAt: 90 };
const exhausted = { tip: 100, scannedThrough: 90 };

test('canonical proposals retain only their proposal ID outside either signed block limit', () => {
  const delta = { proposalId, status: 'canonical', txId: broadcast.txId } as const;
  for (const [operation, last] of [[broadcast, 82], [{ ...broadcast, txExpiresAt: 78 }, 78]] as const) {
    assert.deepEqual(resolveOperation(operation, delta, { ...exhausted, block: last }),
      { status: 'confirmed', receipt: { proposalId, txId: broadcast.txId, block: last } });
    assert.deepEqual(resolveOperation(operation, delta, { ...exhausted, block: last + 1 }),
      { status: 'confirmed', receipt: { proposalId } });
  }
});

test('restore binds the serialized operation to its account and Guardian before any reads', () => {
  const serialized = JSON.parse(JSON.stringify(broadcast));
  const recovered = readOperationHandle(serialized, handle.accountId, handle.guardianCommitment);
  serialized.proposalId = other;
  assert.equal(recovered.proposalId, proposalId);
  for (const change of [{ network: 'mainnet' }, { guardianCommitment: proposalId }, { accountId: other },
    { version: 2 }, { nonce: 1.5 }, { scanFrom: -1 }, { txExpiresAt: undefined }, { txId: 'short' }]) {
    assert.throws(() => readOperationHandle({ ...broadcast, ...change } as OperationHandle, handle.accountId, handle.guardianCommitment));
  }
});

test('same-nonce operations and transaction hashes are distinguished in restored receipts', () => {
  const included = { ...exhausted, block: 75 };
  assert.deepEqual(resolveOperation(broadcast, { proposalId: other, status: 'canonical' }, exhausted), { status: 'replaced' });
  assert.deepEqual(resolveOperation(broadcast, { proposalId, status: 'canonical' }, exhausted),
    { status: 'confirmed', receipt: { proposalId } });
  assert.deepEqual(resolveOperation(broadcast, null, included), { status: 'unknown' });
  assert.deepEqual(resolveOperation(broadcast, null, included, undefined, true),
    { status: 'confirmed', receipt: { proposalId, txId: broadcast.txId, block: 75 } });
  assert.deepEqual(resolveOperation(broadcast, { proposalId, status: 'candidate' }, included), { status: 'pending' });
  assert.deepEqual(resolveOperation(broadcast, { proposalId, status: 'canonical', txId: broadcast.txId }, included),
    { status: 'confirmed', receipt: { proposalId, txId: broadcast.txId, block: 75 } });
  for (const txId of [other, undefined]) {
    assert.deepEqual(resolveOperation(broadcast, { proposalId, status: 'canonical', txId }, included),
      { status: 'confirmed', receipt: { proposalId } });
  }
  assert.deepEqual(resolveOperation(broadcast, { proposalId: other, status: 'canonical' }, included), { status: 'unknown' });
});

test('canonical note and account commitments reproduce Miden execution IDs for a new and an existing account', async t => {
  const client = await MidenClient.createMock();
  t.after(() => client[Symbol.asyncDispose]());
  await client.syncChain();
  const recipient = await client.accounts.create();
  const faucet = await client.accounts.create({ type: FaucetType.FungibleFaucet, symbol: 'TEST', decimals: 4, maxSupply: 1_000_000n });
  for (const nonce of [1, 2]) {
    const { txId, result } = await client.transactions.mint({ account: faucet.id(), to: recipient.id(), amount: 1000n, type: 'private' });
    const execution = result.executedTransaction();
    const initial = execution.initialAccountHeader().to_commitment().toHex();
    const final = execution.finalAccountHeader().to_commitment().toHex();
    assert.equal(transactionIdFromDelta(nonce, initial, final, execution), txId.toHex());
    assert.notEqual(transactionIdFromDelta(nonce, initial, initial, execution), txId.toHex());
    await client.proveBlock();
    await client.syncChain();
  }
});

test('approval expiry or missing evidence cannot establish non-inclusion of a broadcast', () => {
  assert.equal(resolveOperation(handle, null, exhausted).status, 'unknown');
  assert.equal(resolveOperation(broadcast, null, { tip: 100, scannedThrough: 89 }).status, 'unknown');
  assert.equal(resolveOperation(broadcast, undefined, exhausted).status, 'unknown');
  assert.equal(resolveOperation(broadcast, { proposalId, status: 'retained' }, exhausted).status, 'pending');
  assert.equal(resolveOperation(broadcast, { proposalId: other, status: 'candidate' }, { tip: 75, scannedThrough: 75 }).status, 'unknown');
  // A second executor may have landed the same proposal under another transaction ID.
  assert.equal(resolveOperation(broadcast, null, exhausted, handle.nonce).status, 'unknown');
  assert.equal(resolveOperation(broadcast, null, exhausted).status, 'unknown');
  assert.equal(resolveOperation(broadcast, null, exhausted, handle.nonce - 1).status, 'expired');
});
