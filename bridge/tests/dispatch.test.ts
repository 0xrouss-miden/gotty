import assert from 'node:assert/strict';
import test from 'node:test';
import { zeroHash, type Hex } from 'viem';
import { dispatchPrepared } from '../src/core/dispatch.ts';
import { WalletRequestDeclinedError } from '../src/core/errors.ts';
import { approvalHash, depositHash, sender } from './arc-fixture.ts';

type Attempt = { attempted: boolean; hash?: Hex };
const original: Attempt = { attempted: false };
const checkpoint = (hash?: Hex): Attempt => ({ attempted: true, hash });

function fixture() {
  const controller = new AbortController();
  const writes: Attempt[] = [];
  let current = original;
  const submit = (send: (beforeBroadcast: (hash: Hex) => Promise<void>) => Promise<Hex>, afterSave?: (next: Attempt) => void) =>
    dispatchPrepared(original, { from: sender }, {
      signal: controller.signal,
      async save(next, previous) {
        assert.deepEqual(previous, current);
        writes.push(next);
        current = next;
        afterSave?.(next);
      },
      send: (_call, _signal, beforeBroadcast) => send(beforeBroadcast),
    }, checkpoint);
  return { controller, writes, submit };
}

test('aborting while reserving a request clears only the undispatched attempt', async () => {
  const { controller, writes, submit } = fixture();
  await assert.rejects(submit(async () => assert.fail('Unexpected wallet request'), () => controller.abort()),
    { name: 'AbortError' });
  assert.deepEqual(writes, [checkpoint(), original]);
});

test('a session ending during the final provider check cannot open a wallet request', async () => {
  const controller = new AbortController();
  let saved = original;
  await assert.rejects(dispatchPrepared(original, { from: sender }, {
    signal: controller.signal,
    async save(next, previous) {
      assert.deepEqual(previous, saved);
      saved = next;
    },
    async recheck() { controller.abort(); },
    async send() { return assert.fail('Unexpected wallet request'); },
  }, checkpoint), { name: 'AbortError' });
  assert.deepEqual(saved, original);
});

test('a placeholder hash never reaches local broadcast or replaces an attempt', async () => {
  const { writes, submit } = fixture();
  await assert.rejects(submit(async beforeBroadcast => {
    await beforeBroadcast(zeroHash);
    return assert.fail('Unexpected broadcast');
  }), /valid transaction hash/);
  assert.deepEqual(writes, [checkpoint()]);
});

test('a session ending while the local hash is saved stops broadcast and preserves the hash', async () => {
  const { controller, writes, submit } = fixture();
  let broadcasts = 0;
  await assert.rejects(submit(async beforeBroadcast => {
    await beforeBroadcast(depositHash);
    broadcasts++;
    return depositHash;
  }, next => { if (next.hash) controller.abort(); }), { name: 'AbortError' });
  assert.equal(broadcasts, 0);
  assert.deepEqual(writes, [checkpoint(), checkpoint(depositHash)]);
});

test('a browser wallet reply after logout still saves its already dispatched transaction', async () => {
  const { controller, writes, submit } = fixture();
  await assert.rejects(submit(async () => {
    controller.abort();
    return depositHash;
  }), { name: 'AbortError' });
  assert.deepEqual(writes, [checkpoint(), checkpoint(depositHash)]);
});

test('callbacks for the same hash share one write and a conflicting reply cannot replace it', async () => {
  const { writes, submit } = fixture();
  await assert.rejects(submit(async beforeBroadcast => {
    await Promise.all([beforeBroadcast(depositHash), beforeBroadcast(depositHash)]);
    return approvalHash;
  }), /transaction hash changed/);
  assert.deepEqual(writes, [checkpoint(), checkpoint(depositHash)]);
});

test('a refusal after the signed hash was recorded cannot reopen the transfer', async () => {
  const { writes, submit } = fixture();
  await assert.rejects(submit(async beforeBroadcast => {
    await beforeBroadcast(depositHash);
    throw new WalletRequestDeclinedError();
  }), WalletRequestDeclinedError);
  assert.deepEqual(writes, [checkpoint(), checkpoint(depositHash)]);
});
