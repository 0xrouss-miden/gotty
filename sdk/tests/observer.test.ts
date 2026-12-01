import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { AccountObserver } from '../src/miden/observer.ts';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function authority(signal: AbortSignal) {
  return { signal, assertActive: () => signal.throwIfAborted(), readOnly: <T>(read: () => Promise<T>) => read() };
}

test('subscribers and manual refresh share samples, including incoming notes at an unchanged nonce', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const { signal } = new AbortController();
  const notes: string[] = [];
  let reads = 0;
  const observer = new AccountObserver(authority(signal), async () => {
    reads++;
    return { nonce: 3n, notes: [...notes] };
  });
  const slow: string[][] = [], fast: string[][] = [];
  const stop = observer.watch({ intervalMs: 100, onSnapshot: state => slow.push(state.notes) });
  const panel = new AbortController();
  observer.watch({ intervalMs: 10, signal: panel.signal, onSnapshot: state => fast.push(state.notes) });
  t.mock.timers.tick(0);
  const [first, second] = await Promise.all([observer.refresh(), observer.refresh()]);
  assert.deepEqual([first.nonce, second.nonce], [3n, 3n]);
  assert.equal(reads, 1);
  notes.push('incoming');
  t.mock.timers.tick(10);
  await setImmediate();
  assert.deepEqual(slow, [[], ['incoming']]);
  assert.deepEqual(fast, slow);
  panel.abort();
  t.mock.timers.tick(99);
  await setImmediate();
  assert.equal(reads, 2);
  await observer.refresh();
  t.mock.timers.tick(1);
  await setImmediate();
  assert.equal(reads, 3);
  assert.equal(slow.length, 3);
  assert.equal(fast.length, 2);
  stop();
  t.mock.timers.tick(1000);
  await setImmediate();
  assert.equal(reads, 3);
});

test('a transaction reserves the next turn during a read and exclusive work keeps the observer idle', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const lifetime = new AbortController();
  const read = deferred<number>(), write = deferred<void>();
  const events: string[] = [];
  const observer = new AccountObserver(authority(lifetime.signal), async () => {
    events.push('reading');
    return read.promise;
  });
  const stop = observer.watch({ intervalMs: 5, onSnapshot: () => events.push('snapshot') });
  t.mock.timers.tick(0);
  await setImmediate();
  const transaction = observer.exclusive(async () => {
    events.push('writing');
    await write.promise;
  });
  await assert.rejects(observer.exclusive(async () => events.push('second write')), { name: 'AccountConflictError', code: 'account_busy' });
  assert.deepEqual(events, ['reading']);
  read.resolve(1);
  await setImmediate();
  assert.deepEqual(events, ['reading', 'snapshot', 'writing']);
  t.mock.timers.tick(20);
  await setImmediate();
  assert.deepEqual(events, ['reading', 'snapshot', 'writing']);
  write.resolve();
  await transaction;
  t.mock.timers.tick(0);
  await setImmediate();
  assert.deepEqual(events, ['reading', 'snapshot', 'writing', 'reading', 'snapshot']);
  stop();
});

test('a foreground transaction runs after the active journal read and before the queued reads', async () => {
  const { signal } = new AbortController();
  const active = deferred<void>();
  const events: string[] = [];
  const observer = new AccountObserver(authority(signal), async () => events.push('full sync'));
  const first = observer.read(async () => { events.push('first receipt'); await active.promise; });
  const second = observer.read(async () => events.push('second receipt'));
  const history = observer.read(async () => events.push('history'));
  await setImmediate();
  const review = observer.exclusive(async () => events.push('review'));
  await assert.rejects(observer.exclusive(async () => events.push('competing review')), { name: 'AccountConflictError', code: 'account_busy' });
  assert.deepEqual(events, ['first receipt']);
  active.resolve();
  await Promise.all([first, second, history, review]);
  assert.deepEqual(events, ['first receipt', 'review', 'second receipt', 'history']);
});

test('a transient error retries and teardown suppresses outstanding samples while the store drains', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const lifetime = new AbortController();
  const pending = deferred<number>();
  const failure = new Error('RPC offline');
  let reads = 0;
  const observer = new AccountObserver(authority(lifetime.signal), async () => {
    reads++;
    if (reads === 1) throw failure;
    return reads === 2 ? 10 : pending.promise;
  });
  const visible: unknown[] = [], other: number[] = [];
  const stop = observer.watch({ intervalMs: 10, onSnapshot: sample => visible.push(sample), onError: error => visible.push(error) });
  observer.watch({ intervalMs: 10, onSnapshot: sample => other.push(sample), onError: () => {} });
  t.mock.timers.tick(0);
  await setImmediate();
  t.mock.timers.tick(10);
  await setImmediate();
  assert.deepEqual(visible, [failure, 10]);
  t.mock.timers.tick(10);
  await setImmediate();
  stop();
  const leaving = observer.refresh();
  const queued = observer.read(async () => assert.fail('A queued read ran after logout.'));
  lifetime.abort();
  await Promise.all([leaving, queued].map(result => assert.rejects(result, { name: 'AbortError' })));
  let drained = false;
  const closing = observer.drain().then(() => { drained = true; });
  await setImmediate();
  assert.equal(drained, false);
  pending.resolve(11);
  await closing;
  t.mock.timers.tick(100);
  await setImmediate();
  assert.deepEqual(visible, [failure, 10]);
  assert.deepEqual(other, [10]);
  assert.equal(reads, 3);
});
