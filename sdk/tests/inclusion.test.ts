import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AccountConflictError } from '@gotty/miden';
import { isPaymentRequestId, PaymentHostError, waitForPaymentStatus } from '@gotty/miden/dapp';
import {
  isIncludedReceipt, mergeOperationHandle, parseOperationHandle, waitForInclusion, type OperationHandle, type OperationStatus,
} from '@gotty/miden/operations';

const accountId = '0x' + '42'.repeat(15);
const guardianCommitment = '0x' + 'aa'.repeat(32);
const proposalId = '0x' + 'bb'.repeat(32);
const txId = '0x' + 'cc'.repeat(32);
const review: OperationHandle = {
  version: 1, network: 'testnet', accountId, guardianCommitment, proposalId, nonce: 3, scanFrom: 100, approvalExpiresAt: 132,
};
const broadcast = { ...review, txId, txExpiresAt: 130 };
const receipt = { proposalId, txId, block: 109 };

test('checkout and operation reads honor the same inclusive bounds and require an exact checkpoint', () => {
  for (const handle of [broadcast, { ...broadcast, approvalExpiresAt: 130, txExpiresAt: 132 }]) {
    for (const block of [99, 100, 130, 131, 109.9, Number.NaN]) {
      assert.equal(isIncludedReceipt(handle, { ...receipt, block }), block === 100 || block === 130);
    }
    assert.equal(isIncludedReceipt(handle, { ...receipt, proposalId: txId }), false);
    assert.equal(isIncludedReceipt(handle, { ...receipt, txId: proposalId }), false);
  }
  assert.equal(isIncludedReceipt(review, receipt), false);
});

test('a busy status read resumes within the original timeout while a changed account stops the wait', async () => {
  let reads = 0;
  const session = { id: accountId, signal: new AbortController().signal,
    async getOperationStatus(): Promise<OperationStatus> {
      if (++reads === 1) throw new AccountConflictError('account_busy');
      if (reads > 2) throw new AccountConflictError('account_state_changed');
      return { status: 'confirmed', receipt };
    } };
  assert.deepEqual(await waitForInclusion(session, broadcast, { intervalMs: 1 }), { status: 'included', receipt });
  await assert.rejects(waitForInclusion(session, broadcast), { code: 'account_state_changed' });
  assert.equal(reads, 3);
});

test('an adapter can wait on one order through a busy host and partial confirmations without requesting a payment', async () => {
  const signal = new AbortController().signal;
  const id = 'invoice:1';
  const included = { status: 'included', txId, block: 109 } as const;
  const steps = ['pending', 'confirmed', 'unknown'] as const;
  const seen: string[] = [];
  const result = await waitForPaymentStatus(async request => {
    seen.push(request);
    if (seen.length === 1) throw new PaymentHostError('busy');
    return seen.length <= 4 ? { status: steps[seen.length - 2] } : included;
  }, id, { signal, intervalMs: 1 });
  assert.deepEqual(result, included);
  assert.deepEqual(seen, Array(5).fill(id));
  assert.ok(isPaymentRequestId('a'.repeat(128)));
  for (const invalid of ['', 'a/b', 'a'.repeat(129)]) {
    assert.equal(isPaymentRequestId(invalid), false);
    await assert.rejects(waitForPaymentStatus(() => assert.fail('invalid ID must not be sent'), invalid, { signal }), { code: 'invalid_request' });
  }
  await assert.rejects(waitForPaymentStatus(async () => ({ status: 'pending' }), id, { signal, timeoutMs: 10 }), { name: 'TimeoutError' });
  await assert.rejects(waitForPaymentStatus(async () => included, id, { signal: AbortSignal.abort() }), { name: 'AbortError' });
  for (const status of ['denied', 'replaced', 'expired'] as const) {
    assert.deepEqual(await waitForPaymentStatus(async () => ({ status }), id, { signal }), { status });
  }
});

test('stored version 1 handles without an approval height survive a reload and an older delayed save', () => {
  // Fixed wire data, independent of the current serializer and type definitions.
  const stored = JSON.parse(`{
    "version": 1,
    "network": "testnet",
    "accountId": "0x424242424242424242424242424242",
    "guardianCommitment": "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "proposalId": "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    "nonce": 3,
    "scanFrom": 100,
    "txId": "0xcccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
    "txExpiresAt": 130
  }`);
  const saved = parseOperationHandle(stored, accountId);
  assert.deepEqual(saved, stored);
  const early = parseOperationHandle({ version: 1, network: 'testnet', accountId, guardianCommitment, proposalId, nonce: 3, scanFrom: 100 }, accountId);
  assert.deepEqual(mergeOperationHandle(saved, early), stored);
  assert.deepEqual(mergeOperationHandle(early, saved), stored);
  // A status-only record cannot supply or erase the window of a different checkpoint.
  assert.throws(() => mergeOperationHandle(early, broadcast), /conflicts/);
  assert.throws(() => mergeOperationHandle(broadcast, early), /conflicts/);
});

test('portable checkpoints keep only a complete transaction and cannot overwrite a different payment', () => {
  const file = JSON.parse(JSON.stringify(broadcast));
  const copy = parseOperationHandle(file, accountId);
  file.txId = proposalId;
  assert.ok(Object.isFrozen(copy));
  assert.deepEqual(copy, broadcast);
  assert.deepEqual(mergeOperationHandle(undefined, review), review);
  assert.deepEqual(mergeOperationHandle(review, broadcast), broadcast);
  assert.deepEqual(mergeOperationHandle(broadcast, review), broadcast);
  assert.deepEqual(mergeOperationHandle(broadcast, broadcast), broadcast);
  for (const field of [
    { network: 'mainnet' }, { version: 2 }, { accountId: '0x' + '00'.repeat(15) }, { guardianCommitment: txId },
    { proposalId: txId }, { scanFrom: 101 }, { approvalExpiresAt: 133 }, { nonce: 5 }, { txId: proposalId }, { txExpiresAt: 129 },
  ]) {
    assert.throws(() => mergeOperationHandle(broadcast, { ...broadcast, ...field } as OperationHandle));
  }
  for (const field of [
    { txId: undefined }, { txExpiresAt: undefined }, { nonce: 0 }, { scanFrom: -1 }, { approvalExpiresAt: 99 },
    { txExpiresAt: 99 }, { guardianCommitment: 'not a word' }, { noteBytes: [1, 2] },
  ]) assert.throws(() => parseOperationHandle({ ...broadcast, ...field }, accountId));
});

test('only a receipt for the original proposal, execution and inclusion window ends the wait successfully', async () => {
  const input = { ...broadcast };
  const statuses: OperationStatus[] = [
    { status: 'unknown' }, { status: 'pending' }, { status: 'confirmed', receipt: { proposalId } },
    { status: 'confirmed', receipt: { ...receipt, proposalId: txId } },
    { status: 'confirmed', receipt: { ...receipt, txId: proposalId } },
    { status: 'confirmed', receipt: { ...receipt, block: 99 } },
    { status: 'confirmed', receipt: { ...receipt, block: 131 } },
    { status: 'confirmed', receipt },
  ];
  const session = {
    id: accountId, signal: new AbortController().signal,
    async getOperationStatus(handle: OperationHandle) {
      assert.deepEqual(handle, broadcast);
      assert.ok(Object.isFrozen(handle));
      const next = statuses.shift();
      assert.ok(next);
      return next;
    },
  };
  const result = waitForInclusion(session, input, { intervalMs: 1 });
  input.txId = proposalId;
  assert.deepEqual(await result, { status: 'included', receipt });
  assert.equal(statuses.length, 0);
});

test('invalid checkpoints and timer options stop before a read, and terminal statuses stop after one read', async t => {
  const read = t.mock.fn(async (): Promise<OperationStatus> => ({ status: 'expired' }));
  const session = { id: accountId, signal: new AbortController().signal, getOperationStatus: read };
  await assert.rejects(waitForInclusion(session, review), /before broadcast/);
  await assert.rejects(waitForInclusion({ ...session, id: 'different' }, broadcast));
  await assert.rejects(waitForInclusion(session, broadcast, { intervalMs: 0 }), RangeError);
  await assert.rejects(waitForInclusion(session, broadcast, { timeoutMs: Infinity }), RangeError);
  await assert.rejects(waitForInclusion(session, broadcast, { signal: AbortSignal.abort() }), { name: 'AbortError' });
  assert.equal(read.mock.callCount(), 0);
  assert.deepEqual(await waitForInclusion(session, broadcast), { status: 'expired' });
  read.mock.mockImplementation(async () => ({ status: 'replaced' as const }));
  assert.deepEqual(await waitForInclusion(session, broadcast), { status: 'replaced' });
  assert.equal(read.mock.callCount(), 2);
});

test('ending the caller, wallet or deadline stops a pending read and ignores its late result', async t => {
  for (const end of ['caller', 'session', 'timeout']) {
    const lifetime = new AbortController(), caller = new AbortController();
    const reason = new Error('Host switched wallet');
    let release!: (result: OperationStatus) => void;
    const read = t.mock.fn(() => new Promise<OperationStatus>(resolve => { release = resolve; }));
    const session = { id: accountId, signal: lifetime.signal, getOperationStatus: read };
    const result = waitForInclusion(session, broadcast, { intervalMs: 1, timeoutMs: end === 'timeout' ? 15 : 1_000, signal: caller.signal });
    if (end === 'session') lifetime.abort(reason);
    if (end === 'caller') caller.abort(reason);
    await assert.rejects(result, error => end === 'timeout'
      ? error instanceof DOMException && error.name === 'TimeoutError' : error === reason);
    release({ status: 'confirmed', receipt });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(read.mock.callCount(), 1);
  }
});

test('a shorter signed approval window bounds inclusion even when the transaction expires later', async () => {
  const statuses: OperationStatus[] = [
    { status: 'confirmed', receipt: { ...receipt, block: 120 } }, { status: 'confirmed', receipt },
  ];
  const session = { id: accountId, signal: new AbortController().signal, getOperationStatus: async () => statuses.shift()! };
  const result = await waitForInclusion(session, { ...broadcast, approvalExpiresAt: 109 }, { intervalMs: 1 });
  assert.deepEqual(result, { status: 'included', receipt });
});

test('ending the host between reads cancels the polling delay', async t => {
  const host = new AbortController();
  const read = t.mock.fn(async (): Promise<OperationStatus> => ({ status: 'pending' }));
  const session = { id: accountId, signal: new AbortController().signal, getOperationStatus: read };
  const result = waitForInclusion(session, broadcast, { signal: host.signal, intervalMs: 60_000 });
  await new Promise(resolve => setImmediate(resolve));
  host.abort();
  await assert.rejects(result, { name: 'AbortError' });
  assert.equal(read.mock.callCount(), 1);
});
