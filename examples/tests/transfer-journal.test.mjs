import assert from 'node:assert/strict';
import { test } from 'node:test';
import { issuer, noteId, recipient, sender } from '../../bridge/tests/arc-fixture.ts';
import { releaseClaim, savedClaim } from '../../demo/src/funding/claim-journal.ts';
import { withFundingLock, withFundingPrompt } from '../../demo/src/funding/locks.ts';
import {
  archiveFunding, archives, finishFunding, indexDelivery, readFunding, restoreFunding, resumableArchives,
  savedDelivery, saveFunding, submitFunding,
} from '../../demo/src/funding/transfer-journal.ts';
import { delivery, deposit, draft, journal, key, reserveClaim, review, word } from './dynamic/journal-fixture.mjs';

test('handled storage and wallet failures leave no rejected Web Lock callback', async t => {
  const { locks } = journal(t, draft);
  const request = locks.request.bind(locks);
  const reported = [];
  // Firefox reports failed callbacks separately, even when the caller
  // handles the rejected request. Record what the browser would report.
  locks.request = (...args) => {
    const run = args.pop();
    return request(...args, async lock => {
      try { return await run(lock); }
      catch (error) { reported.push(error); throw error; }
    });
  };

  const full = new DOMException('Full', 'QuotaExceededError');
  await assert.rejects(withFundingPrompt(key, () => withFundingLock(key, () => { throw full; })), error => error === full);
  const closed = new DOMException('Closed', 'AbortError');
  await assert.rejects(withFundingPrompt(key, async () => { throw closed; }), error => error === closed);
  const saved = await withFundingPrompt(key, async () => {
    await assert.rejects(withFundingPrompt(key, async () => assert.fail('Overlapping prompt')), /another tab/);
    return draft;
  });
  assert.equal(saved, draft);
  assert.deepEqual(reported, []);
});

test('reformatting after review prevents a stale prompt, update, delivery index, archive or removal', async t => {
  const { storage, signal } = journal(t);
  const reviewed = await readFunding(sender, recipient);
  const changed = JSON.stringify(deposit, null, 2);
  storage.setItem(key, changed);
  const provider = { submit: () => assert.fail('A stale view reached the provider') };
  await assert.rejects(submitFunding(key, reviewed, provider, 'deposit', { signal }), /changed/);
  await assert.rejects(saveFunding(key, reviewed.transfer, reviewed, signal), /changed/);
  await assert.rejects(indexDelivery(key, { ...reviewed, ...delivery }, signal), /changed/);
  await assert.rejects(archiveFunding(key, reviewed, signal), /changed/);
  await assert.rejects(finishFunding(key, reviewed, signal), /changed/);
  assert.deepEqual(Object.keys(storage), [key]);
  assert.equal(storage.getItem(key), changed);
  await finishFunding(key, await readFunding(sender, recipient), signal);
  assert.equal(storage.getItem(key), null);
});

test('a session ending in the storage queue cannot create a draft, index delivery or finish tracking', async t => {
  const { storage, locks } = journal(t);
  const reviewed = await readFunding(sender, recipient);
  for (const action of [
    signal => indexDelivery(key, { ...reviewed, ...delivery }, signal),
    signal => finishFunding(key, reviewed, signal),
  ]) {
    const controller = new AbortController();
    locks.beforeWrite = () => controller.abort();
    await assert.rejects(action(controller.signal), { name: 'AbortError' });
    assert.equal(storage.getItem(key), reviewed.raw);
    assert.equal(savedDelivery(key, reviewed.transfer), undefined);
  }
  storage.removeItem(key);
  const controller = new AbortController();
  locks.beforeWrite = () => controller.abort();
  await assert.rejects(saveFunding(key, reviewed.transfer, null, controller.signal), { name: 'AbortError' });
  assert.equal(storage.getItem(key), null);
});

test('each provider write follows the previous checkpoint, even when the initial quote is formatted', async t => {
  const { storage, signal } = journal(t, draft);
  storage.setItem(key, JSON.stringify(draft, null, 2));
  const reviewed = await readFunding(sender, recipient);
  const pending = { ...reviewed.transfer, state: { deposit: { afterBlock: '11' } } };
  const attached = { ...pending, state: { deposit: deposit.deposit } };
  const saved = await submitFunding(key, reviewed, {
    async submit(current, action, { save }) {
      assert.equal(action, 'deposit');
      await save(pending, current);
      await assert.rejects(save(attached, current), /current deposit/);
      await save(attached, pending);
      return attached;
    },
  }, 'deposit', { signal });
  assert.equal(saved.raw, storage.getItem(key));
  assert.deepEqual(JSON.parse(saved.raw), deposit);
});

test('a failed hash write reports only the last saved attempt and preserves the storage error', async t => {
  const { storage, signal } = journal(t, draft);
  const reviewed = await readFunding(sender, recipient);
  const pending = { ...reviewed.transfer, state: { deposit: { afterBlock: '11' } } };
  const full = new DOMException('Storage full', 'QuotaExceededError');
  const snapshots = [];
  await assert.rejects(submitFunding(key, reviewed, {
    async submit(current, action, { save }) {
      assert.equal(action, 'deposit');
      await save(pending, current);
      storage.setItem = () => { throw full; };
      await save({ ...pending, state: { deposit: deposit.deposit } }, pending);
    },
  }, 'deposit', { signal }, saved => snapshots.push(saved)), error => error === full);
  assert.deepEqual(snapshots, [{ raw: storage.getItem(key), transfer: pending }]);
  assert.deepEqual(JSON.parse(snapshots[0].raw).deposit, pending.state.deposit);
});

test('an archived delivery reserves only its note even while another deposit is active', async t => {
  const { storage, signal } = journal(t);
  const current = await readFunding(sender, recipient);
  await indexDelivery(key, { ...current, ...delivery }, signal);
  await archiveFunding(key, current, signal);
  storage.setItem(key, JSON.stringify({ ...draft, amount: '2000000' }));
  assert.equal(await reserveClaim(sender, { ...review, noteId: word(4) }, signal, issuer), undefined);
  assert.equal(await reserveClaim(sender, { ...review, amount: 2n }, signal, issuer), undefined);
  assert.equal(await reserveClaim(sender, { ...review, visibility: 'private' }, signal, issuer), undefined);
  assert.equal(await reserveClaim(sender, { ...review, faucetId: recipient }, signal, issuer), undefined);
  assert.ok(await reserveClaim(sender, review, signal));
  assert.deepEqual(savedClaim(key, noteId, recipient).operation, review.operation);
  await assert.rejects(reserveClaim(sender, review, signal), /already has a saved attempt/);
});

test('a dashboard mint before attestation stays reserved after restoring an archive', async t => {
  const { storage, signal } = journal(t);
  await archiveFunding(key, await readFunding(sender, recipient), signal);
  assert.equal(await reserveClaim(sender, review, signal, recipient), undefined);
  const held = await reserveClaim(sender, review, signal, issuer);
  await restoreFunding(sender, recipient, archives(key)[0], signal);
  await assert.rejects(reserveClaim(sender, review, signal, issuer), /already has a saved attempt/);
  await releaseClaim(key, noteId, held);
  assert.equal(savedClaim(key, noteId, recipient), undefined);
  assert.equal(storage.getItem(key), JSON.stringify(deposit));
});

test('a saved wallet placeholder preserves the attempt and its exact bytes until recovery', async t => {
  const { storage, signal } = journal(t);
  const placeholder = { ...deposit.deposit, hash: word(0).toUpperCase() };
  for (const input of [{ ...draft, deposit: placeholder },
    { ...draft, output: draft.amount, state: { deposit: placeholder } }]) {
    const raw = JSON.stringify(input, null, 2);
    storage.setItem(key, raw);
    const pending = await readFunding(sender, recipient);
    assert.equal(pending.evidence?.depositAttempted, true);
    assert.equal(pending.evidence.sourceHash, undefined);
    assert.deepEqual(pending.transfer.state.deposit, { afterBlock: '11' });
    assert.equal(storage.getItem(key), raw);
    const recovered = { ...pending.transfer, state: { deposit: deposit.deposit } };
    await saveFunding(key, recovered, pending, signal);
    assert.equal((await readFunding(sender, recipient)).evidence.sourceHash, deposit.deposit.hash);
  }
});

test('a future field or different account cannot be normalized away on reload', async t => {
  const { storage } = journal(t);
  for (const value of [
    { ...deposit, deposit: { ...deposit.deposit, action: 'v2' } },
    { ...deposit, hash: word(0) },
    { ...deposit, deposit: { ...deposit.deposit, approvalHash: word(0) } },
    { ...deposit, sender: '0x' + '1'.repeat(40) },
    { ...deposit, recipient: issuer },
  ]) {
    const raw = JSON.stringify(value);
    storage.setItem(key, raw);
    assert.deepEqual(await readFunding(sender, recipient), { raw, transfer: undefined });
    assert.equal(storage.getItem(key), raw);
  }
});

test('a lowercase EVM sender reopens under its checksum address without changing the saved bytes', async t => {
  const transfer = { ...deposit, sender: sender.toLowerCase() };
  const { storage, signal } = journal(t, transfer);
  const raw = storage.getItem(key);
  storage.setItem(key + '/delivery', JSON.stringify({ ...delivery, transfer }, null, 2));
  const reviewed = await readFunding(draft.sender, recipient);
  assert.equal(reviewed.transfer.sender, draft.sender);
  assert.equal(reviewed.raw, raw);
  assert.equal(savedDelivery(key, reviewed.transfer).noteId, noteId);
  await archiveFunding(key, reviewed, signal);
  await restoreFunding(sender, recipient, archives(key)[0], signal);
  assert.equal(storage.getItem(key), raw);
  assert.ok(await reserveClaim(sender, review, signal));
});

test('older archives marked unreadable are reconsidered only if the current provider validates them', async t => {
  const { storage, signal } = journal(t);
  storage.removeItem(key);
  const archive = (index, record) => {
    const id = key + '/archive/' + index + '/record';
    const saved = JSON.stringify(record, null, 2);
    const raw = JSON.stringify({ saved, time: index, delivery: null, unreadable: true });
    storage.setItem(id, raw);
    return { id, raw, saved };
  };
  const formatted = archive(1, deposit);
  const future = archive(2, { ...deposit, action: 'v2' });
  const unrelated = archive(3, { ...deposit, recipient: issuer });
  assert.ok(await reserveClaim(sender, review, signal, issuer));
  const { items, unavailable } = await resumableArchives(sender, recipient);
  assert.equal(unavailable, false);
  assert.deepEqual(items.map(item => item.id), [formatted.id]);
  await restoreFunding(sender, recipient, items[0], signal);
  assert.equal(storage.getItem(key), formatted.saved);
  assert.equal(storage.getItem(future.id), future.raw);
  assert.equal(storage.getItem(unrelated.id), unrelated.raw);
  await assert.rejects(reserveClaim(sender, review, signal, issuer), /already has a saved attempt/);
});
