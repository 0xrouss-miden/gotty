import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readOperationHandle, resolveOperation, type OperationHandle } from '../src/miden/operations.ts';

const proposalId = '0x' + '11'.repeat(32);
const other = '0x' + '22'.repeat(32);
const handle: OperationHandle = {
  version: 1, network: 'testnet', accountId: '0x' + '44'.repeat(15), guardianCommitment: other,
  proposalId, nonce: 2, scanFrom: 50, approvalExpiresAt: 82,
};
const broadcast = { ...handle, txId: '0x' + '33'.repeat(32), txExpiresAt: 90 };
const exhausted = { tip: 100, scannedThrough: 90 };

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
  assert.deepEqual(resolveOperation(broadcast, { proposalId: other, status: 'canonical' }, exhausted), { status: 'replaced' });
  assert.deepEqual(resolveOperation(broadcast, { proposalId, status: 'canonical' }, exhausted),
    { status: 'confirmed', receipt: { proposalId } });
  assert.deepEqual(resolveOperation(broadcast, null, { ...exhausted, block: 75 }),
    { status: 'confirmed', receipt: { proposalId, txId: broadcast.txId, block: 75 } });
  assert.deepEqual(resolveOperation(broadcast, { proposalId: other, status: 'canonical' }, { ...exhausted, block: 75 }),
    { status: 'unknown' });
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
