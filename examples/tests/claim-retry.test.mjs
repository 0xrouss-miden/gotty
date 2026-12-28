import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { IDBFactory } from 'fake-indexeddb';
import { issuer, noteId, recipient, sender } from '../../bridge/tests/arc-fixture.ts';
import { claimCheckpoint, reserveClaim, savedClaim } from '../../demo/src/funding/claim-journal.ts';
import { archiveFunding, indexDelivery, readFunding } from '../../demo/src/funding/transfer-journal.ts';
import { operationKey, saveOperation } from '../../demo/src/operation-store.ts';
import { saveCandidateCheckpoint } from '../shared/candidateCheckpoint.ts';
import { delivery, draft, journal, key, review, word } from './dynamic/journal-fixture.mjs';

const fromDemo = createRequire(new URL('../../demo/src/ui/session.tsx', import.meta.url));
const { ReviewCanceledError } = fromDemo('@gotty/miden/miden/errors');

async function unrelatedMint(t) {
  const { signal, storage, locks } = journal(t);
  const other = { ...review, noteId: word(33) };
  const first = await reserveClaim(sender, other, signal, issuer);
  const execution = { ...other.operation, txId: word(44), txExpiresAt: 125 };
  saveOperation(execution, signal);
  await indexDelivery(key, { ...await readFunding(sender, recipient), ...delivery }, signal);
  const next = { ...other, operation: { ...other.operation, proposalId: word(35) } };
  const prepare = status => claimCheckpoint({
    id: recipient,
    async getOperationStatus(handle) { assert.deepEqual(handle, execution); return { status }; },
  }, sender, next, signal, issuer);
  return { signal, storage, locks, other, first, execution, next, prepare };
}

for (const outcome of ['expired', 'replaced']) {
  test('canceling a new review during sync preserves the ' + outcome + ' attempt for an unrelated mint', async t => {
    const { signal, storage, locks, other, first, execution, next, prepare } = await unrelatedMint(t);
    const checkpoint = await prepare(outcome);
    const canceled = new ReviewCanceledError(next.operation.proposalId);
    const reviewKey = operationKey(next.operation);
    const id = key + '/claim/' + other.noteId;
    saveOperation(next.operation, signal);

    // Neither another tab's reservation nor a changed execution can
    // authorize cleanup of the interrupted review.
    locks.beforeWrite = () => storage.setItem(id, first.raw + ' ');
    await checkpoint.reject(canceled);
    assert.ok(storage.getItem(reviewKey));
    storage.setItem(id, first.raw);
    locks.beforeWrite = () => storage.removeItem(operationKey(execution));
    await checkpoint.reject(canceled);
    assert.ok(storage.getItem(reviewKey));
    saveOperation(execution, signal);
    delete locks.beforeWrite;
    await checkpoint.reject(canceled);
    assert.equal(storage.getItem(reviewKey), null);
    assert.deepEqual(savedClaim(key, other.noteId, recipient), first);
    assert.equal(storage.getItem(operationKey(execution)), JSON.stringify(execution));
  });

  test('a same-value dashboard mint can reopen after a different delivery when its prior attempt is ' + outcome, async t => {
    const { signal, storage, locks, other, first, execution, next, prepare } = await unrelatedMint(t);
    for (const status of ['pending', 'unknown', 'confirmed']) await assert.rejects(prepare(status), /saved attempt/);
    assert.deepEqual(savedClaim(key, other.noteId, recipient), first);
    const stale = await prepare(outcome);
    locks.beforeWrite = () => storage.removeItem(operationKey(execution));
    await assert.rejects(stale.verify(next.operation, signal), /saved attempt/);
    saveOperation(execution, signal);
    const id = key + '/claim/' + other.noteId;
    const changed = await prepare(outcome);
    locks.beforeWrite = () => storage.setItem(id, first.raw + ' ');
    await assert.rejects(changed.verify(next.operation, signal), /saved attempt/);
    assert.equal(storage.getItem(id), first.raw + ' ');
    delete locks.beforeWrite;
    const [fresh, competing] = await Promise.all([prepare(outcome), prepare(outcome)]);
    await fresh.verify(next.operation, signal);
    await assert.rejects(competing.verify(next.operation, signal), /saved attempt/);
    assert.deepEqual(savedClaim(key, other.noteId, recipient).operation, next.operation);
    assert.equal(savedClaim(key, noteId, recipient), undefined);
  });

  test('a hashless archive allows a same-value dashboard mint to retry after its claim was ' + outcome, async t => {
    const { signal, storage } = journal(t, { ...draft, deposit: { afterBlock: '11' } });
    await archiveFunding(key, await readFunding(sender, recipient), signal);
    const original = await reserveClaim(sender, review, signal, issuer);
    assert.ok(original);
    const execution = { ...review.operation, txId: word(44), txExpiresAt: 125 };
    saveOperation(execution, signal);
    const next = { ...review, operation: { ...review.operation, proposalId: word(35) } };
    const prepare = status => claimCheckpoint({
      id: recipient, async getOperationStatus(handle) { assert.deepEqual(handle, execution); return { status }; },
    }, sender, next, signal, issuer);
    for (const status of ['pending', 'unknown', 'confirmed']) await assert.rejects(prepare(status), /saved attempt/);
    const retry = await prepare(outcome);
    assert.deepEqual(savedClaim(key, noteId, recipient), original);
    await retry.withPrompt(() => retry.verify(next.operation, signal));
    assert.deepEqual(savedClaim(key, noteId, recipient).operation, next.operation);
    assert.ok(storage.getItem(operationKey(execution)));
  });

  test('a linked ' + outcome + ' claim stops before the dashboard saves another review, even after archive', async t => {
    const { signal, storage } = journal(t);
    const active = await readFunding(sender, recipient);
    await indexDelivery(key, { ...active, ...delivery }, signal);
    const original = await reserveClaim(sender, review, signal);
    const execution = { ...review.operation, txId: word(44), txExpiresAt: 125 };
    saveOperation(execution, signal);
    const next = { ...review, operation: { ...review.operation, proposalId: word(35) } };
    const wallet = { id: recipient, async getOperationStatus(handle) { assert.deepEqual(handle, execution); return { status: outcome }; } };
    async function authorize() {
      const checkpoint = await claimCheckpoint(wallet, sender, next, signal, issuer);
      saveOperation(next.operation, signal);
      await checkpoint.verify(next.operation, signal);
    }
    async function expectOriginal() {
      await assert.rejects(authorize(), /saved attempt/);
      assert.equal(storage.getItem(operationKey(next.operation)), null);
      assert.ok(storage.getItem(operationKey(execution)));
      assert.deepEqual(savedClaim(key, noteId, recipient), original);
    }
    await expectOriginal();
    await archiveFunding(key, active, signal);
    await expectOriginal();
  });
}

test('a delivery linked after retry preparation still blocks the new reservation', async t => {
  const { signal } = journal(t);
  const original = await reserveClaim(sender, review, signal, issuer);
  const active = await readFunding(sender, recipient);
  await indexDelivery(key, { ...active, ...delivery, noteId: word(33) }, signal);
  const next = { ...review, operation: { ...review.operation, proposalId: word(35) } };
  const wallet = { id: recipient, getOperationStatus: async () => ({ status: 'expired' }) };
  const retry = await claimCheckpoint(wallet, sender, next, signal, issuer);
  await indexDelivery(key, { ...active, ...delivery }, signal);
  await assert.rejects(retry.withPrompt(async () => assert.fail('Unexpected authorization')), /saved attempt/);
  await assert.rejects(retry.verify(next.operation, signal), /saved attempt/);
  assert.deepEqual(savedClaim(key, noteId, recipient), original);
});

test('only a fresh, exact abandonment can resolve a proposal-only mint after a proof failure', async t => {
  const { signal, storage } = journal(t);
  const original = await reserveClaim(sender, review, signal, issuer);
  await indexDelivery(key, { ...await readFunding(sender, recipient), ...delivery, noteId: word(77) }, signal);
  const next = { ...review, operation: { ...review.operation, proposalId: word(35) } };
  const { scanFrom, ...identity } = review.operation;
  const checkpoint = {
    ...identity, phase: 'prepared', boundBlock: scanFrom, txId: word(46), prevCommitment: word(47),
    newCommitment: word(48), boundBlockCommitment: word(49), candidateTimestamp: '2026-12-03T01:02:03Z',
  };
  let result = 'abandoned';
  const read = t.mock.fn();
  const wallet = {
    id: recipient, getOperationStatus: async () => ({ status: 'unknown' }),
    async getCandidateAbandonment(saved, options) {
      read(saved);
      assert.equal(options.signal, signal);
      return { status: result };
    },
  };
  const prepare = () => claimCheckpoint(wallet, sender, next, signal, issuer);
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB');
  Object.defineProperty(globalThis, 'indexedDB', { value: new IDBFactory(), configurable: true });
  t.after(() => previous ? Object.defineProperty(globalThis, 'indexedDB', previous) : Reflect.deleteProperty(globalThis, 'indexedDB'));
  await saveCandidateCheckpoint('0x' + '99'.repeat(20), checkpoint, 0, signal);
  for (const change of [{ proposalId: word(61) }, { nonce: 3 }, { guardianCommitment: word(62) },
    { boundBlock: scanFrom - 1 }, { approvalExpiresAt: 131 }]) {
    await saveCandidateCheckpoint(sender, { ...checkpoint, ...change }, 0, signal);
  }
  await assert.rejects(prepare(), /saved attempt/);
  assert.equal(read.mock.callCount(), 0);

  await saveCandidateCheckpoint(sender, checkpoint, 0, signal);
  for (const status of ['waiting', 'retained', 'inconclusive', 'requestUnconfirmed', 'landed', 'replaced']) {
    result = status;
    await assert.rejects(prepare(), /saved attempt/);
    assert.deepEqual(savedClaim(key, noteId, recipient), original);
  }
  assert.equal(read.mock.callCount(), 6);
  assert.deepEqual(read.mock.calls[0].arguments[0], checkpoint);
  result = 'abandoned';
  const stale = await prepare();
  const execution = { ...review.operation, txId: word(44), txExpiresAt: 125 };
  saveOperation(execution, signal);
  await assert.rejects(stale.verify(next.operation, signal), /saved attempt/);
  await assert.rejects(prepare(), /saved attempt/);
  assert.equal(read.mock.callCount(), 7);
  storage.removeItem(operationKey(execution));
  const retry = await prepare();
  assert.equal(read.mock.callCount(), 8);
  await retry.withPrompt(() => retry.verify(next.operation, signal));
  assert.deepEqual(savedClaim(key, noteId, recipient).operation, next.operation);
});
