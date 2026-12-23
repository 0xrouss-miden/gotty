import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { AccountConflictError } from '../src/miden/errors.ts';
import { AccountObserver } from '../src/miden/account/observer.ts';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function authority(signal: AbortSignal) {
  return { signal, assertActive: () => signal.throwIfAborted(), readOnly: <T>(read: () => Promise<T>) => read() };
}

test('one shared read gives each listener and manual caller independent nested data', async () => {
  const original = { notes: [{ amount: 1n }, { amount: 2n }] };
  const observer = new AccountObserver(authority(new AbortController().signal), async () => original);
  const seen: typeof original[] = [];
  const first = observer.watch({ onSnapshot: value => { value.notes.shift(); value.notes[0].amount = 0n; } });
  const second = observer.watch({ onSnapshot: value => seen.push(value) });
  try {
    const [a, b] = await Promise.all([observer.refresh(), observer.refresh()]);
    assert.deepEqual(a.notes, [{ amount: 1n }, { amount: 2n }]);
    a.notes[0].amount = 99n;
    assert.deepEqual(seen, [original]);
    assert.deepEqual(b, original);
  } finally { first(); second(); }
});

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

test('a foreground transaction waits for the active journal read and lets displaced readers retry', async () => {
  const { signal } = new AbortController();
  const active = deferred<void>();
  const events: string[] = [];
  const observer = new AccountObserver(authority(signal), async () => events.push('full sync'));
  const first = observer.read(async () => { events.push('first receipt'); await active.promise; });
  const receipt = () => observer.read(async () => events.push('second receipt'));
  const history = () => observer.read(async () => events.push('history'));
  const queued = [receipt(), history()];
  await setImmediate();
  const review = observer.exclusive(async () => events.push('review'));
  await assert.rejects(observer.exclusive(async () => events.push('competing review')), { name: 'AccountConflictError', code: 'account_busy' });
  await Promise.all(queued.map(read => assert.rejects(read, { code: 'account_busy' })));
  assert.deepEqual(events, ['first receipt']);
  active.resolve();
  await Promise.all([first, review]);
  await Promise.all([receipt(), history()]);
  assert.deepEqual(events, ['first receipt', 'review', 'second receipt', 'history']);
});

test('a read started from an asynchronous foreground callback cannot wait on its own caller', async () => {
  const { signal } = new AbortController();
  let reads = 0;
  const observer = new AccountObserver(authority(signal), async () => ++reads);
  const outcome = observer.exclusive(async () => {
    await Promise.resolve();
    await assert.rejects(observer.read(async () => ++reads), { code: 'account_busy' });
    await assert.rejects(observer.refresh(), { code: 'account_busy' });
    return 'saved';
  });
  assert.equal(await Promise.race([outcome, setImmediate('blocked')]), 'saved');
  assert.equal(reads, 0);
  assert.equal(await observer.refresh(), 1);
});

test('canceled requests release all 32 queue slots while an active native read drains', async () => {
  const active = deferred<void>();
  const observer = new AccountObserver(authority(new AbortController().signal), async () => 42);
  const reading = observer.read(() => active.promise);
  const callers = Array.from({ length: 32 }, () => new AbortController());
  const canceled = callers.map(caller => assert.rejects(observer.read(async () => assert.fail('Canceled read ran'), caller.signal),
    error => error === caller.signal.reason));
  await assert.rejects(observer.refresh(), { code: 'account_busy' });
  for (const caller of callers) caller.abort();
  await Promise.all(canceled);
  const valid = observer.refresh();
  assert.equal(await Promise.race([valid, setImmediate('waiting')]), 'waiting');
  active.resolve();
  await reading;
  assert.equal(await valid, 42);
});

test('a reservation cannot await a read it overtook, even a shared refresh', async () => {
  const { signal } = new AbortController();
  const active = deferred<void>();
  const observer = new AccountObserver(authority(signal), async () => assert.fail('Overtaken sync ran'));
  const first = observer.read(() => active.promise);
  const saved = observer.refresh();
  const shared = observer.refresh();
  const reads = [saved, shared].map(read => assert.rejects(read, { code: 'account_busy' }));
  const outcome = observer.exclusive(async () => {
    await Promise.all(reads);
    return 'saved';
  });
  active.resolve();
  await first;
  assert.equal(await Promise.race([outcome, setImmediate('blocked')]), 'saved');
});

test('a displaced refresh neither delays the first sample nor notifies watchers of a failed read', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const active = deferred<void>();
  const observer = new AccountObserver(authority(new AbortController().signal), async () => 42);
  const events: unknown[] = [];
  const stop = observer.watch({ onSnapshot: sample => events.push(sample), onError: error => events.push(error) });
  const first = observer.read(() => active.promise);
  const refresh = observer.refresh();
  const write = observer.exclusive(async () => {});
  await assert.rejects(refresh, { code: 'account_busy' });
  active.resolve();
  await Promise.all([first, write]);
  t.mock.timers.tick(0);
  await setImmediate();
  stop();
  assert.deepEqual(events, [42]);
});

test('a conflict from a running snapshot is still delivered to watchers', async () => {
  const failure = new AccountConflictError('account_busy');
  const observer = new AccountObserver(authority(new AbortController().signal), async () => { throw failure; });
  const errors: unknown[] = [];
  const stop = observer.watch({ onSnapshot: () => {}, onError: error => errors.push(error) });
  await assert.rejects(observer.refresh(), error => error === failure);
  stop();
  assert.deepEqual(errors, [failure]);
});

test('explicit queries and shared refreshes wait for native cleanup after scoped cancellation', async () => {
  const scope = new AbortController();
  const drain = deferred<void>();
  const events: string[] = [];
  const observer = new AccountObserver(authority(new AbortController().signal), async () => {
    events.push('snapshot');
    return 42;
  });
  const pending = observer.exclusive(async () => {
    events.push('working');
    await drain.promise;
    events.push('released');
  }, { drainOnAbort: scope.signal });
  await setImmediate();
  await assert.rejects(observer.read(async () => events.push('too early')), { code: 'account_busy' });
  await assert.rejects(observer.refresh(), { code: 'account_busy' });
  scope.abort();
  const query = observer.read(async () => events.push('reading'));
  const snapshots = Promise.all([observer.refresh(), observer.refresh()]);
  try {
    assert.equal(await Promise.race([snapshots, setImmediate('waiting')]), 'waiting');
    await assert.rejects(observer.exclusive(async () => events.push('overlap')), { code: 'account_busy' });
    assert.deepEqual(events, ['working']);
  } finally { drain.resolve(); }
  await Promise.all([pending, query]);
  assert.deepEqual(await snapshots, [42, 42]);
  assert.deepEqual(events, ['working', 'released', 'reading', 'snapshot']);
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
