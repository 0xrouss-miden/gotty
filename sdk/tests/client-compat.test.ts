import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { GuardianHttpClient } from '@openzeppelin/guardian-client';
import { guardGuardianDispatch, guardGuardianExecution, guardGuardianRead } from '../src/miden/guardian/client-compat.ts';

const client = () => new GuardianHttpClient('https://guardian.invalid');
const active = () => {};

test('a changed client fails before running or installing any partial guards', async () => {
  for (const value of [undefined, 1, 'changed']) {
    const guardian = client();
    Object.defineProperty(guardian, 'pushDelta', { value, configurable: true });
    const before = Object.getOwnPropertyDescriptors(guardian);
    await assert.rejects(guardGuardianExecution(guardian, active, async () => assert.fail('Action ran')), /pushDelta/);
    assert.deepEqual(Object.getOwnPropertyDescriptors(guardian), before);
  }
  const sealed = Object.preventExtensions(client());
  await assert.rejects(guardGuardianRead(sealed, active, async () => assert.fail('Action ran')), /getSession/);
});

test('partial installation unwinds only the methods installed by this call', async () => {
  const guardian = client();
  const failure = new Error('second method installation failed');
  const proxy = new Proxy(guardian, {
    defineProperty(target, name, descriptor) {
      if (name === 'signDeltaProposal') throw failure;
      return Reflect.defineProperty(target, name, descriptor);
    },
  });
  await assert.rejects(guardGuardianExecution(proxy, active, async () => assert.fail('Action ran')), error => error === failure);
  assert.equal(Object.hasOwn(guardian, 'getSession'), false);
});

test('a nested guard restores the outer guard and the exact original descriptor on error', async () => {
  const guardian = client();
  Object.defineProperty(guardian, 'getSession', { configurable: true, enumerable: true, value: () => null });
  const before = Object.getOwnPropertyDescriptors(guardian);
  const failure = new Error('failed read');
  await assert.rejects(guardGuardianExecution(guardian, active, async () => {
    const outer = guardian.getSession;
    await guardGuardianRead(guardian, active, async () => {
      assert.notEqual(guardian.getSession, outer);
      assert.equal(guardian.getSession(), null);
    });
    assert.equal(guardian.getSession, outer);
    throw failure;
  }), error => error === failure);
  assert.deepEqual(Object.getOwnPropertyDescriptors(guardian), before);
});

test('cancellation keeps a method guarded until the actual client call drains', async () => {
  const guardian = client();
  const stop = new AbortController();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const original = guardian.getSession;
  const reading = guardGuardianRead(guardian, () => stop.signal.throwIfAborted(), async () => {
    await gate;
    return guardian.getSession();
  });
  stop.abort();
  await setImmediate();
  assert.notEqual(guardian.getSession, original);
  release();
  await assert.rejects(reading, { name: 'AbortError' });
  assert.equal(guardian.getSession, original);
});

test('cleanup leaves a newer owner in place', async () => {
  const guardian = client();
  const newer = () => null;
  await guardGuardianRead(guardian, active, async () => {
    Object.defineProperty(guardian, 'getSession', { configurable: true, value: newer });
  });
  assert.equal(guardian.getSession, newer);
});

test('only known payment routes can write and each delivery gets its own dispatch check', async () => {
  const guardian = client();
  const sent: string[] = [];
  const writes: string[] = [];
  const fetch = async (path: string) => { sent.push(path); return Response.json({}); };
  Object.defineProperty(guardian, 'fetch', { configurable: true, value: fetch });
  const send = (path: string, method: string) => Reflect.get(guardian, 'fetch').call(guardian, path, { method });
  await guardGuardianDispatch(guardian, active, async kind => { writes.push(kind); }, async () => {
    await send('/state?account=example', 'GET');
    await send('/delta/proposal', 'POST');
    await send('/delta/proposal', 'PUT');
    await send('/delta', 'POST');
    await send('/delta', 'POST');
    await assert.rejects(send('/new-version', 'POST'), /route/i);
    await assert.rejects(send('/delta', 'PATCH'), /route/i);
  });
  assert.deepEqual(writes, ['approval', 'approval', 'execution', 'execution']);
  assert.deepEqual(sent, ['/state?account=example', '/delta/proposal', '/delta/proposal', '/delta', '/delta']);
  assert.equal(Reflect.get(guardian, 'fetch'), fetch);
});
