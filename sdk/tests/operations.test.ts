import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Endpoint, FaucetType, MidenClient, RpcClient } from '@miden-sdk/miden-sdk';
import { GuardianHttpClient, GuardianHttpError } from '@openzeppelin/guardian-client';
import { inspectOperation, resolveOperation } from '../src/miden/operation-recovery/chain.ts';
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
  assert.deepEqual(resolveOperation(broadcast, null, { ...included, block: broadcast.scanFrom }, undefined, true),
    { status: 'unknown' });
  assert.deepEqual(resolveOperation(broadcast, { proposalId, status: 'candidate' }, included), { status: 'pending' });
  assert.deepEqual(resolveOperation(broadcast, { proposalId, status: 'canonical', txId: broadcast.txId }, included),
    { status: 'confirmed', receipt: { proposalId, txId: broadcast.txId, block: 75 } });
  for (const txId of [other, undefined]) {
    assert.deepEqual(resolveOperation(broadcast, { proposalId, status: 'canonical', txId }, included),
      { status: 'confirmed', receipt: { proposalId } });
  }
  assert.deepEqual(resolveOperation(broadcast, { proposalId: other, status: 'canonical' }, included), { status: 'unknown' });
  assert.deepEqual(resolveOperation(broadcast, { proposalId: other, status: 'canonical' }), { status: 'unknown' });
  assert.deepEqual(resolveOperation(handle, { proposalId: other, status: 'canonical' }), { status: 'replaced' });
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
  assert.equal(resolveOperation(broadcast, { proposalId, status: 'discarded' }, exhausted, handle.nonce - 1).status, 'expired');
  assert.equal(resolveOperation(broadcast, { proposalId: other, status: 'discarded' }, exhausted, handle.nonce - 1).status, 'unknown');
  assert.equal(resolveOperation(broadcast, { proposalId: other, status: 'canonical' }, { tip: 49, scannedThrough: 49 }).status, 'unknown');
  assert.equal(resolveOperation(broadcast, { proposalId, status: 'pending' }, exhausted, handle.nonce - 1).status, 'pending');
});

test('expiry needs a complete scan and the original account’s canonical nonce', async t => {
  const accountId = '0x' + '11'.repeat(15);
  const operation = { ...broadcast, accountId };
  const guardian = new GuardianHttpClient('https://guardian.invalid'), rpc = new RpcClient(new Endpoint('https://rpc.invalid'));
  const delta = t.mock.method(guardian, 'getDelta', async () => {
    throw new GuardianHttpError(404, 'Not found', JSON.stringify({
      code: 'delta_not_found', message: 'No delta', meta: { retryable: false },
    }));
  });
  const head = { accountId, nonce: operation.nonce - 1, commitment: other };
  const canonical = t.mock.method(guardian, 'getCanonicalNonce', async () => head);
  const header = t.mock.method(rpc, 'getBlockHeaderByNumber', async () => ({ blockNum: () => operation.txExpiresAt + 1 }));
  const row = (height: number, payer = accountId, id = operation.txId) =>
    ({ blockNum: () => height, accountId: () => ({ toString: () => payer }), id: () => ({ toHex: () => id }) });
  const scans = t.mock.method(rpc, 'syncTransactions', async () => [row(60, accountId, other)]);
  const read = async () => (await inspectOperation(operation, guardian, rpc, operation.scanFrom)).result.status;
  assert.equal(await read(), 'expired');
  for (const change of [{ accountId: handle.accountId }, { nonce: -1 }, { nonce: 0.5 }]) {
    canonical.mock.mockImplementationOnce(async () => ({ ...head, ...change }));
    assert.equal(await read(), 'unknown');
  }
  canonical.mock.mockImplementationOnce(async () => { throw new Error('Guardian unavailable'); });
  assert.equal(await read(), 'unknown');
  const calls = canonical.mock.callCount();
  for (const status of [408, 429, 503]) {
    delta.mock.mockImplementationOnce(async () => { throw new GuardianHttpError(status, 'Unavailable', ''); });
    assert.equal(await read(), 'unknown');
  }
  const refused = new GuardianHttpError(403, 'Forbidden', '');
  delta.mock.mockImplementationOnce(async () => { throw refused; });
  await assert.rejects(read(), error => error === refused);
  for (const record of [row(49), row(91), row(65.5), row(65, handle.accountId)]) {
    scans.mock.mockImplementationOnce(async () => [record]);
    assert.equal(await read(), 'unknown');
  }
  for (const tip of [Infinity, 2 ** 32, 99.5]) {
    header.mock.mockImplementationOnce(async () => ({ blockNum: () => tip }));
    assert.equal(await read(), 'unknown');
  }
  assert.equal(canonical.mock.callCount(), calls, 'An incomplete scan cannot establish expiry.');

  // A stale local cursor may cover the entire window. A failed rescan or a
  // conflicting entry in that range cannot authorize treating this payment as expired.
  const recheck = async () => (await inspectOperation(operation, guardian, rpc, operation.txExpiresAt + 1,
    { tip: operation.txExpiresAt + 1, canonicalNonce: head.nonce })).result.status;
  for (const rows of [[row(60)], [row(60), row(61)]]) {
    scans.mock.mockImplementationOnce(async () => rows);
    assert.equal(await recheck(), 'unknown');
    assert.deepEqual(scans.mock.calls.at(-1)?.arguments.slice(0, 2), [operation.scanFrom, operation.txExpiresAt]);
  }
  scans.mock.mockImplementationOnce(async () => { throw new Error('RPC unavailable'); });
  assert.equal(await recheck(), 'unknown');
  assert.equal(await recheck(), 'expired');
  assert.equal(canonical.mock.callCount(), calls, 'The live attempt already read this account head.');
});
