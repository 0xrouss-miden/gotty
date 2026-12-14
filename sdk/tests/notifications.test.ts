import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { notify } from '../src/miden/account/notifications.ts';

test('notifications isolate errors, including rejected thenables and a failing host reporter', async t => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'reportError');
  const reports: unknown[] = [];
  Object.defineProperty(globalThis, 'reportError', { configurable: true, value(error: unknown) {
    reports.push(error);
    throw new Error('host error reporter failed');
  } });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'reportError', original);
    else Reflect.deleteProperty(globalThis, 'reportError');
  });

  const direct = new Error('sync');
  const deferred = new Error('async');
  const thenable = new Error('thenable');
  notify(() => { throw direct; });
  notify(async () => { throw deferred; });
  notify(() => ({ then(_resolve: unknown, reject: (error: unknown) => void) { reject(thenable); } }));
  assert.equal(notify(() => new Promise(() => {})), undefined);
  await setImmediate();
  assert.deepEqual(reports, [direct, deferred, thenable]);
});
