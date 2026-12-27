import assert from 'node:assert/strict';
import { test } from 'node:test';
import { prepareArcDeposit } from '../../bridge/src/index.ts';
import { depositHash, issuer, noteId, recipient, sender } from '../../bridge/tests/arc-fixture.ts';
import {
  archiveFunding, archives, finishFunding, fundingKey, indexDelivery, readFunding, restoreFunding, resumableArchives,
  savedDelivery, saveFunding, submitFunding,
} from '../../demo/src/funding/transfer-journal.ts';
import { releaseClaim, reserveClaim, savedClaim } from '../../demo/src/funding/claim-journal.ts';

const word = n => '0x' + n.toString(16).padStart(64, '0');
const key = fundingKey(sender, recipient);
const draft = prepareArcDeposit({ sender, recipient, amount: 1_000_000n });
const deposit = { ...draft, deposit: { afterBlock: '11', hash: depositHash } };
const review = {
  kind: 'claim', visibility: 'public', noteId, faucetId: issuer, amount: 1_000_000n,
  operation: { version: 1, network: 'testnet', accountId: recipient, guardianCommitment: word(30),
    proposalId: word(31), nonce: 1, scanFrom: 98, approvalExpiresAt: 130 },
};
const delivery = { step: 'delivered', noteId, block: 100 };

// The browser tests exercise real Web Locks. Here we can place a competing
// write or a session abort exactly between the read and the lock callback.
function journal(t, initial = deposit) {
  class Storage {
    getItem(id) { return this[id] ?? null; }
    setItem(id, value) { this[id] = String(value); }
    removeItem(id) { delete this[id]; }
  }
  const storage = new Storage();
  const controller = new AbortController();
  const locks = {
    async request(name, options, run) {
      if (run) return run({ name });
      assert.equal(name, key);
      locks.beforeWrite?.();
      return options();
    },
  };
  for (const [name, value] of Object.entries({ navigator: { locks }, localStorage: storage })) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true });
    t.after(() => original ? Object.defineProperty(globalThis, name, original) : Reflect.deleteProperty(globalThis, name));
  }
  storage.setItem(key, JSON.stringify(initial));
  return { storage, locks, controller, signal: controller.signal };
}

test('reformatting after review prevents a stale prompt, update, delivery index, archive or removal', async t => {
  const { storage, signal } = journal(t);
  const reviewed = await readFunding(sender, recipient);
  const changed = JSON.stringify(deposit, null, 2);
  storage.setItem(key, changed);
  const provider = { submit: () => assert.fail('A stale view reached the provider') };
  await assert.rejects(submitFunding(key, reviewed, provider, 'deposit', { signal }), /changed/);
  await assert.rejects(saveFunding(key, reviewed.transfer, reviewed), /changed/);
  await assert.rejects(indexDelivery(key, { ...reviewed, ...delivery }), /changed/);
  await assert.rejects(archiveFunding(key, reviewed, signal), /changed/);
  await assert.rejects(finishFunding(key, reviewed), /changed/);
  assert.deepEqual(Object.keys(storage), [key]);
  assert.equal(storage.getItem(key), changed);
  await finishFunding(key, await readFunding(sender, recipient));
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

test('an archived delivery reserves only its note even while another deposit is active', async t => {
  const { storage, signal } = journal(t);
  const current = await readFunding(sender, recipient);
  await indexDelivery(key, { ...current, ...delivery });
  await archiveFunding(key, current, signal);
  storage.setItem(key, JSON.stringify({ ...draft, amount: '2000000' }));
  assert.equal(await reserveClaim(sender, { ...review, noteId: word(4) }, signal, issuer), undefined);
  assert.equal(await reserveClaim(sender, { ...review, amount: 2n }, signal, issuer), undefined);
  assert.equal(await reserveClaim(sender, { ...review, visibility: 'private' }, signal, issuer), undefined);
  assert.equal(await reserveClaim(sender, { ...review, faucetId: recipient }, signal, issuer), undefined);
  assert.equal(typeof await reserveClaim(sender, review, signal), 'function');
  assert.deepEqual(savedClaim(key, noteId, recipient).operation, review.operation);
  await assert.rejects(reserveClaim(sender, review, signal), /already has a saved attempt/);
});

test('a dashboard mint before attestation stays reserved after restoring an archive', async t => {
  const { storage, signal } = journal(t);
  await archiveFunding(key, await readFunding(sender, recipient), signal);
  assert.equal(await reserveClaim(sender, review, signal, recipient), undefined);
  const release = await reserveClaim(sender, review, signal, issuer);
  await restoreFunding(sender, recipient, archives(key)[0], signal);
  await assert.rejects(reserveClaim(sender, review, signal, issuer), /already has a saved attempt/);
  await release();
  assert.equal(savedClaim(key, noteId, recipient), undefined);
  assert.equal(storage.getItem(key), JSON.stringify(deposit));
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
  const release = await reserveClaim(sender, review, signal, issuer);
  storage.setItem(key, JSON.stringify(draft));
  await assert.rejects(releaseClaim(key, noteId, savedClaim(key, noteId, recipient), { reviewed, signal }), /deposit changed/);
  storage.setItem(key, reviewed.raw);
  await release();
  const other = { ...review.operation, proposalId: word(44) };
  await reserveClaim(sender, { ...review, operation: other }, signal, issuer);
  await assert.rejects(release(), /current claim/);
  assert.deepEqual(savedClaim(key, noteId, recipient).operation, other);
});

test('a future field or different account cannot be normalized away on reload', async t => {
  const { storage } = journal(t);
  for (const value of [
    { ...deposit, deposit: { ...deposit.deposit, action: 'v2' } },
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
  assert.equal(typeof await reserveClaim(sender, review, signal), 'function');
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
  await assert.rejects(releaseClaim(key, noteId, reservation, { reviewed, signal }), /current claim/);
  assert.equal(storage.getItem(id), formatted + ' ');
  await releaseClaim(key, noteId, savedClaim(key, noteId, recipient), { reviewed, signal });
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
  assert.equal(typeof await reserveClaim(sender, review, signal, issuer), 'function');
});

test('a browser without Web Locks can claim unrelated notes and cannot dispatch a funding claim', async t => {
  const { signal } = journal(t);
  delete navigator.locks;
  assert.equal(await reserveClaim(sender, { ...review, amount: 1n }, signal, issuer), undefined);
  await assert.rejects(reserveClaim(sender, review, signal, issuer), /Web Locks/);
  assert.equal(savedClaim(key, noteId, recipient), undefined);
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
  assert.equal(typeof await reserveClaim(sender, review, signal, issuer), 'function');
  const { items, unavailable } = await resumableArchives(sender, recipient);
  assert.equal(unavailable, false);
  assert.deepEqual(items.map(item => item.id), [formatted.id]);
  await restoreFunding(sender, recipient, items[0], signal);
  assert.equal(storage.getItem(key), formatted.saved);
  assert.equal(storage.getItem(future.id), future.raw);
  assert.equal(storage.getItem(unrelated.id), unrelated.raw);
  await assert.rejects(reserveClaim(sender, review, signal, issuer), /already has a saved attempt/);
});
