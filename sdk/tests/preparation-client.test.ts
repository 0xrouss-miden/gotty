import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MidenClient } from '@miden-sdk/miden-sdk';
import { preparationClient } from '../src/miden/account/preparation-client.ts';

test('a preparation uses the native receiver and leaves both client and resources untouched', async t => {
  const native = await MidenClient.createMock();
  t.after(() => native[Symbol.asyncDispose]());
  const { client, guard } = preparationClient(native);
  const original = native.getSyncHeight;
  const get = native.accounts.get;
  const account = await native.accounts.create();
  const expected = await native.getSyncHeight();
  const read = client.getSyncHeight;
  let checks = 0;
  await guard(() => checks++, async () => {
    assert.equal(await read(), expected);
    const stored = await client.accounts.get(account.id());
    assert.equal(stored?.id().toString(), account.id().toString());
    assert.equal(native.getSyncHeight, original);
    assert.equal(native.accounts.get, get);
    await assert.rejects(guard(() => {}, async () => assert.fail('Unexpected second owner')), /already|active/);
  });
  assert.equal(checks, 5);
  assert.equal(await read(), expected);
  assert.equal(checks, 5);
});

test('cancellation while a native call drains stops the next step and leaves the session reusable', async t => {
  const native = await MidenClient.createMock();
  t.after(() => native[Symbol.asyncDispose]());
  const { client, guard } = preparationClient(native);
  const height = await native.getSyncHeight();
  let finish!: (value: typeof height) => void;
  const pending = new Promise<typeof height>(resolve => { finish = resolve; });
  const read = t.mock.method(native, 'getSyncHeight', () => pending);
  const stop = new AbortController();
  const sync = t.mock.method(native, 'syncChain', native.syncChain);
  const inFlight = guard(() => stop.signal.throwIfAborted(), async () => {
    await client.getSyncHeight();
    return client.syncChain();
  });
  assert.equal(read.mock.callCount(), 1);
  stop.abort();
  finish(height);
  await assert.rejects(inFlight, { name: 'AbortError' });
  assert.equal(sync.mock.callCount(), 0);
  assert.equal(await client.getSyncHeight(), height);
  assert.equal(read.mock.callCount(), 2);
});

test('an unsupported client fails before the preparation starts', async t => {
  const native = await MidenClient.createMock();
  t.after(() => native[Symbol.asyncDispose]());
  const { guard } = preparationClient(native);
  Object.defineProperty(native.notes, 'import', { configurable: true, value: undefined });
  await assert.rejects(guard(() => {}, async () => assert.fail('Action ran')), /required import method/);
});
