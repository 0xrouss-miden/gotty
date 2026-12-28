import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { issuer, noteId, recipient, sender } from '../../bridge/tests/arc-fixture.ts';
import { claimCheckpoint, releaseClaim, reserveClaim, savedClaim } from '../../demo/src/funding/claim-journal.ts';
import {
  archiveFunding, archives, finishFunding, indexDelivery, readFunding, restoreFunding, saveFunding,
} from '../../demo/src/funding/transfer-journal.ts';
import { operationKey, saveOperation } from '../../demo/src/operation-store.ts';
import { delivery, deposit, draft, journal, key, review, word } from './dynamic/journal-fixture.mjs';

// Use the demo's copy of the SDK so an actual typed rejection reaches its journal.
const fromDemo = createRequire(new URL('../../demo/src/ui/session.tsx', import.meta.url));
const { ReviewCanceledError, ReviewExpiredError, ReviewPreflightError, SpendingSignatureRejectedError, WalletRequestError } =
  fromDemo('@gotty/miden/miden/errors');

test('active and archived deposits cannot move between saving a claim review and reserving the note', async t => {
  const { signal, storage } = journal(t);
  const active = await readFunding(sender, recipient);
  const conflict = /open in another tab/;
  for (const archived of [false, true]) {
    if (archived) await archiveFunding(key, active, signal);
    const checkpoint = await claimCheckpoint({ id: recipient }, sender, review, signal, issuer);
    await checkpoint.withPrompt(async () => {
      saveOperation(review.operation, signal);
      if (archived) {
        await assert.rejects(restoreFunding(sender, recipient, archives(key)[0], signal), conflict);
        await assert.rejects(saveFunding(key, active.transfer, null, signal), conflict);
      } else {
        await assert.rejects(archiveFunding(key, active, signal), conflict);
        await assert.rejects(finishFunding(key, active, signal), conflict);
        await assert.rejects(indexDelivery(key, { ...active, ...delivery, noteId: word(77) }, signal), conflict);
      }
      await checkpoint.verify(review.operation, signal);
    });
    const held = savedClaim(key, noteId, recipient);
    assert.deepEqual(held.operation, review.operation);
    await releaseClaim(key, noteId, held);
    assert.equal(storage.getItem(operationKey(review.operation)), null);
  }
  await restoreFunding(sender, recipient, archives(key)[0], signal);
  assert.equal(storage.getItem(key), active.raw);
});

test('expiry during the first sync clears only an unsigned review with no competing claim or transaction', async t => {
  const { signal, storage, locks } = journal(t);
  const { operation } = review;
  const checkpoint = await claimCheckpoint({ id: recipient }, sender, review, signal, issuer);
  saveOperation(operation, signal);
  const expired = new ReviewExpiredError('review_expired', operation.proposalId);
  const reviewKey = operationKey(operation);
  const claimKey = key + '/claim/' + noteId;
  const other = JSON.stringify({ ...operation, proposalId: word(49) });
  const execution = { ...operation, txId: word(50), txExpiresAt: 125 };

  await checkpoint.reject(new ReviewExpiredError('review_expired'));
  await checkpoint.reject(new ReviewExpiredError('review_expired', word(51)));
  assert.ok(storage.getItem(reviewKey));
  locks.beforeWrite = () => storage.setItem(claimKey, other);
  await checkpoint.reject(expired);
  assert.equal(storage.getItem(claimKey), other);
  assert.ok(storage.getItem(reviewKey));
  storage.removeItem(claimKey);
  locks.beforeWrite = () => saveOperation(execution, signal);
  await checkpoint.reject(expired);
  assert.ok(storage.getItem(operationKey(execution)));
  assert.ok(storage.getItem(reviewKey));
  storage.removeItem(operationKey(execution));
  delete locks.beforeWrite;
  await checkpoint.reject(expired);
  assert.equal(storage.getItem(reviewKey), null);
  assert.equal(storage.getItem(claimKey), null);
});

for (const intervening of ['no other write', 'another claim', 'an execution']) {
  test('canceling a claim before the lock resolves handles ' + intervening, async t => {
    const { locks, signal, storage } = journal(t);
    const { operation } = review;
    const checkpoint = await claimCheckpoint({ id: recipient }, sender, review, signal, issuer);
    saveOperation(operation, signal);

    // Let storage finish, then withhold the result of the browser's lock
    // request. The SDK can report cancellation before verify() returns.
    const written = Promise.withResolvers();
    const release = Promise.withResolvers();
    const request = locks.request;
    locks.request = async (...args) => {
      locks.request = async (...next) => { await release.promise; return request(...next); };
      const result = await request(...args);
      written.resolve();
      await release.promise;
      return result;
    };
    const active = new AbortController();
    const verifying = checkpoint.verify(operation, active.signal);
    await written.promise;
    assert.deepEqual(savedClaim(key, noteId, recipient).operation, operation);
    const canceled = new ReviewCanceledError(operation.proposalId);
    active.abort(canceled);
    const cleanup = checkpoint.reject(canceled);
    const claimKey = key + '/claim/' + noteId;
    const other = JSON.stringify({ ...operation, proposalId: word(45) });
    const execution = { ...operation, txId: word(46), txExpiresAt: 125 };
    if (intervening === 'another claim') storage.setItem(claimKey, other);
    if (intervening === 'an execution') saveOperation(execution, signal);
    release.resolve();
    await assert.rejects(verifying, error => error === canceled);
    const guidance = await cleanup;
    if (intervening === 'no other write') {
      assert.equal(storage.getItem(claimKey), null);
      assert.equal(storage.getItem(operationKey(operation)), null);
    } else {
      assert.match(guidance.message, /Check its status in Fund account/);
      assert.ok(storage.getItem(operationKey(operation)));
      if (intervening === 'another claim') assert.equal(storage.getItem(claimKey), other);
      else {
        assert.ok(storage.getItem(operationKey(execution)));
        assert.deepEqual(savedClaim(key, noteId, recipient).operation, operation);
      }
    }
  });
}

test('a failed reservation cancels the review but only an unsigned cancellation can remove it', async t => {
  const { signal, storage } = journal(t);
  const { operation } = review;
  const claimKey = key + '/claim/' + noteId;
  const write = storage.setItem.bind(storage);
  storage.setItem = (id, value) => {
    if (id === claimKey) throw new DOMException('Full', 'QuotaExceededError');
    write(id, value);
  };
  for (const reason of [new DOMException('Canceled', 'AbortError'), new ReviewCanceledError(operation.proposalId)]) {
    const active = new AbortController();
    const wallet = {
      id: recipient,
      cancelReview(id) {
        assert.equal(id, operation.proposalId);
        active.abort(reason);
      },
    };
    const checkpoint = await claimCheckpoint(wallet, sender, review, signal, issuer);
    saveOperation(operation, signal);
    await assert.rejects(checkpoint.verify(operation, active.signal), error => error === reason);
    const guidance = await checkpoint.reject(reason);
    assert.match(guidance.message, /browser storage/i);
    assert.equal(storage.getItem(claimKey), null);
    assert.equal(storage.getItem(operationKey(operation)) === null, reason instanceof ReviewCanceledError);
  }
});

test('only a definite failure of the original unsigned proposal can release its checkpoint', async t => {
  const { signal, storage } = journal(t);
  const wallet = { id: recipient, getOperationStatus: () => assert.fail('No previous claim') };
  const checkpoint = await claimCheckpoint(wallet, sender, review, signal, issuer);
  const { operation } = review;
  assert.equal(savedClaim(key, noteId, recipient), undefined);
  saveOperation(operation, signal);
  await checkpoint.verify(operation, signal);
  const claimed = savedClaim(key, noteId, recipient);
  assert.deepEqual(claimed.operation, operation);
  const refusal = new WalletRequestError('wallet_request_rejected', 'MFA_CANCEL');
  for (const failure of [refusal, new DOMException('Session ended', 'AbortError'), new Error('timeout'),
    new ReviewCanceledError(word(46)), new ReviewPreflightError('review_height_unavailable', word(46), new Error('timeout')),
    new ReviewPreflightError('review_wallet_unavailable', word(46), new Error('offline')),
    new SpendingSignatureRejectedError(word(46), refusal), new ReviewExpiredError('review_expired'),
    new ReviewExpiredError('review_expired', word(46)), new ReviewExpiredError('recovery_block_reached', operation.proposalId)]) {
    await checkpoint.reject(failure);
    assert.deepEqual(savedClaim(key, noteId, recipient), claimed);
    assert.ok(storage.getItem(operationKey(operation)));
  }
  await checkpoint.verify(operation, signal);
  await checkpoint.reject(new SpendingSignatureRejectedError(operation.proposalId, refusal));
  assert.equal(savedClaim(key, noteId, recipient), undefined);
  assert.equal(storage.getItem(operationKey(operation)), null);
  await assert.rejects(checkpoint.verify(operation, signal), /saved attempt/);

  for (const code of ['review_height_unavailable', 'review_wallet_unavailable']) {
    const unavailable = await claimCheckpoint(wallet, sender, review, signal, issuer);
    saveOperation(operation, signal);
    await unavailable.verify(operation, signal);
    await unavailable.reject(new ReviewPreflightError(code, operation.proposalId, new Error('timeout')));
    assert.equal(savedClaim(key, noteId, recipient), undefined);
    assert.equal(storage.getItem(operationKey(operation)), null);
  }

  const expiring = await claimCheckpoint(wallet, sender, review, signal, issuer);
  await expiring.verify(operation, signal);
  const expired = new ReviewExpiredError('review_expired', operation.proposalId);
  assert.equal(await expiring.reject(expired), undefined);
  assert.equal(savedClaim(key, noteId, recipient), undefined);

  const another = await claimCheckpoint(wallet, sender, review, signal, issuer);
  await another.verify(operation, signal);
  await another.verify({ ...operation, txId: word(45), txExpiresAt: 128 }, signal);
  await another.reject(new SpendingSignatureRejectedError(operation.proposalId, refusal));
  await another.reject(new ReviewPreflightError('review_height_unavailable', operation.proposalId, new Error('timeout')));
  await another.reject(new ReviewPreflightError('review_wallet_unavailable', operation.proposalId, new Error('offline')));
  assert.match((await another.reject(expired)).message, /Check the original claim/);
  assert.deepEqual(savedClaim(key, noteId, recipient), claimed);
  storage.setItem(key + '/claim/' + noteId, claimed.raw + ' ');
  await assert.rejects(another.verify(operation, signal), /saved attempt/);
});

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

test('a changed archive or aborted session cannot reserve a claim while waiting on the storage lock', async t => {
  const { storage, locks, controller, signal } = journal(t);
  await archiveFunding(key, await readFunding(sender, recipient), signal);
  const [item] = archives(key);
  locks.beforeWrite = () => storage.setItem(item.id, item.raw + ' ');
  await assert.rejects(reserveClaim(sender, review, signal, issuer), /deposit changed/);
  locks.beforeWrite = () => controller.abort();
  await assert.rejects(reserveClaim(sender, review, signal, issuer), { name: 'AbortError' });
  assert.equal(savedClaim(key, noteId, recipient), undefined);
});

test('an old retry or signature rejection cannot release another claim', async t => {
  const { storage, signal } = journal(t);
  const reviewed = await readFunding(sender, recipient);
  const held = await reserveClaim(sender, review, signal, issuer);
  storage.setItem(key, JSON.stringify(draft));
  await assert.rejects(releaseClaim(key, noteId, held, { reviewed, signal, execution: held.operation }), /deposit changed/);
  storage.setItem(key, reviewed.raw);
  await releaseClaim(key, noteId, held);
  const other = { ...review.operation, proposalId: word(44) };
  await reserveClaim(sender, { ...review, operation: other }, signal, issuer);
  await assert.rejects(releaseClaim(key, noteId, held), /current claim/);
  assert.deepEqual(savedClaim(key, noteId, recipient).operation, other);
});

test('a late execution checkpoint prevents release after an earlier refusal or status check', async t => {
  const { storage, locks, signal } = journal(t);
  const reviewed = await readFunding(sender, recipient);
  const checkpoint = await claimCheckpoint({ id: recipient }, sender, review, signal, issuer);
  await checkpoint.verify(review.operation, signal);
  const reservation = savedClaim(key, noteId, recipient);
  const execution = { ...review.operation, txId: word(48), txExpiresAt: 125 };
  locks.beforeWrite = () => saveOperation(execution, signal);
  const guidance = await checkpoint.reject(new ReviewExpiredError('review_expired', review.operation.proposalId));
  assert.match(guidance.message, /Check its status in Fund account/);
  assert.doesNotMatch(guidance.message, /Prepare the transaction again/);
  assert.ok(storage.getItem(operationKey(execution)));
  await assert.rejects(releaseClaim(key, noteId, reservation, { reviewed, signal, execution: review.operation }), /current claim/);
  locks.beforeWrite = () => storage.removeItem(operationKey(execution));
  await assert.rejects(releaseClaim(key, noteId, reservation, { reviewed, signal, execution }), /current claim/);
  assert.deepEqual(savedClaim(key, noteId, recipient), reservation);
  saveOperation(execution, signal);
  delete locks.beforeWrite;
  await releaseClaim(key, noteId, reservation, { reviewed, signal, execution });
  assert.equal(savedClaim(key, noteId, recipient), undefined);
});

test('releasing a formatted claim compares the saved bytes from the status check', async t => {
  const { storage, signal } = journal(t);
  const reviewed = await readFunding(sender, recipient);
  await reserveClaim(sender, review, signal, issuer);
  const id = key + '/claim/' + noteId;
  const formatted = JSON.stringify(review.operation, null, 2);
  storage.setItem(id, formatted);
  const reservation = savedClaim(key, noteId, recipient);
  assert.deepEqual(reservation.operation, review.operation);
  storage.setItem(id, formatted + ' ');
  const retry = { reviewed, signal, execution: reservation.operation };
  await assert.rejects(releaseClaim(key, noteId, reservation, retry), /current claim/);
  assert.equal(storage.getItem(id), formatted + ' ');
  await releaseClaim(key, noteId, savedClaim(key, noteId, recipient), retry);
  assert.equal(savedClaim(key, noteId, recipient), undefined);
});

test('a deposit archived while an empty dashboard waits for a lock requires a fresh review', async t => {
  const { storage, locks, signal } = journal(t);
  storage.removeItem(key);
  locks.beforeWrite = () => storage.setItem(key + '/archive/123/test', JSON.stringify({
    saved: JSON.stringify(deposit), time: 123, delivery: null,
  }));
  await assert.rejects(reserveClaim(sender, review, signal, issuer), /deposit changed/);
  assert.equal(savedClaim(key, noteId, recipient), undefined);
  delete locks.beforeWrite;
  assert.ok(await reserveClaim(sender, review, signal, issuer));
});

test('a browser without Web Locks can claim unrelated notes and cannot dispatch a funding claim', async t => {
  const { signal } = journal(t);
  delete navigator.locks;
  assert.equal(await reserveClaim(sender, { ...review, amount: 1n }, signal, issuer), undefined);
  await assert.rejects(reserveClaim(sender, review, signal, issuer), /Web Locks/);
  assert.equal(savedClaim(key, noteId, recipient), undefined);
});
