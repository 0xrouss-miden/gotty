import assert from 'node:assert/strict';
import { access, mkdir, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { AuthSecretKey, MidenClient } from '@miden-sdk/miden-sdk';
import { GuardianHttpClient } from '@openzeppelin/guardian-client';
import { EcdsaSigner } from '@openzeppelin/miden-multisig-client';
import { GuardianUnavailableError, midenTestnet } from '@gotty/miden';
import { MidenPilotWallet } from '@gotty/miden/miden';
import { createSessionStore } from '#session-store';
import { createSessionStore as createBrowserStore } from '../src/miden/account/store-browser.ts';

test('a native store owns only its own temporary database and keystore', async t => {
  const a = await createSessionStore(() => {});
  t.after(() => a.remove());
  const b = await createSessionStore(() => {});
  t.after(() => b.remove());
  assert.ok(isAbsolute(a.name) && isAbsolute(b.name));
  assert.notEqual(dirname(a.name), dirname(b.name));
  // The native client contacts its node even with autoSync off. Model the files here to keep this test offline.
  await Promise.all([a, b].map(async store => {
    await writeFile(store.name, '');
    await writeFile(store.name + '-wal', '');
    await mkdir(join(dirname(store.name), 'keystore'));
  }));
  await a.remove();
  await assert.rejects(access(dirname(a.name)), { code: 'ENOENT' });
  await access(b.name);
  await access(b.name + '-wal');
  await access(join(dirname(b.name), 'keystore'));
});

test('a failed session waits for sync before tearing down its own SQLite directory', async t => {
  const failure = new Error('Guardian unreachable');
  const signer = new EcdsaSigner(AuthSecretKey.ecdsaWithRNG());
  let path = '', drained = false;
  t.mock.method(GuardianHttpClient.prototype, 'getStatus', async () => { throw failure; });
  t.mock.method(MidenClient, 'create', async (options: Parameters<typeof MidenClient.create>[0]) => {
    assert.ok(options?.storeName && isAbsolute(options.storeName));
    assert.equal(options.exclusive, true);
    path = options.storeName;
    await writeFile(path, '');
    const client = await MidenClient.createMock();
    t.mock.method(client, 'syncChain', async () => {
      await new Promise(resolve => setImmediate(resolve));
      await access(path);
      drained = true;
      throw new Error('Sync failed');
    });
    return client;
  });
  await assert.rejects(MidenPilotWallet.open(midenTestnet, signer, () => {}),
    error => error instanceof GuardianUnavailableError && error.cause === failure);
  assert.ok(drained);
  await assert.rejects(access(dirname(path)), { code: 'ENOENT' });
});

test('a partial native store is removed even when creation fails before returning a client', async t => {
  const failure = new Error('Cannot load genesis');
  let path = '';
  t.mock.method(MidenClient, 'create', async (options: Parameters<typeof MidenClient.create>[0]) => {
    assert.ok(options?.storeName && isAbsolute(options.storeName));
    path = options.storeName;
    await writeFile(path, '');
    throw failure;
  });
  const signer = new EcdsaSigner(AuthSecretKey.ecdsaWithRNG());
  await assert.rejects(MidenPilotWallet.open(midenTestnet, signer, () => {}), error => error === failure);
  await assert.rejects(access(dirname(path)), { code: 'ENOENT' });
});

test('opening preserves both the original failure and a cleanup error and still removes the directory', async t => {
  const offline = new Error('Unavailable'), cleanup = new Error('Dispose failed');
  let path = '';
  t.mock.method(GuardianHttpClient.prototype, 'getStatus', async () => { throw offline; });
  t.mock.method(MidenClient, 'create', async (options: Parameters<typeof MidenClient.create>[0]) => {
    path = options!.storeName!;
    const client = await MidenClient.createMock();
    const dispose = client[Symbol.asyncDispose].bind(client);
    t.mock.method(client, Symbol.asyncDispose, async () => { await dispose(); throw cleanup; });
    return client;
  });
  const signer = new EcdsaSigner(AuthSecretKey.ecdsaWithRNG());
  await assert.rejects(MidenPilotWallet.open(midenTestnet, signer, () => {}), error =>
    error instanceof AggregateError && error.cause instanceof GuardianUnavailableError && error.cause.cause === offline &&
    error.errors[0] === error.cause && error.errors[1] === cleanup);
  await assert.rejects(access(dirname(path)), { code: 'ENOENT' });
});

// The packaged browser test covers real locks and databases in two tabs. These model what a browser can refuse.
function browser(t: TestContext, { request, databases, onDeletion, holdOpen }: {
  request?: LockManager['request']; databases?: () => Promise<IDBDatabaseInfo[]>; onDeletion?: (name: string) => DOMException | undefined;
  holdOpen?: boolean;
}) {
  const deleted: string[] = [];
  const stub = (key: 'navigator' | 'indexedDB', value: unknown) => {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => original ? Object.defineProperty(globalThis, key, original) : Reflect.deleteProperty(globalThis, key));
  };
  stub('navigator', { locks: request && { request } });
  stub('indexedDB', { databases, deleteDatabase(name: string) {
    deleted.push(name);
    const deletion: { onsuccess?: () => void; onerror?: () => void; onblocked?: () => void; error?: DOMException } = {};
    // Another connection can hold the blocked one open for as long as it likes.
    if (name !== blocked) setImmediate(() => {
      if (holdOpen) { deletion.onblocked?.(); return; }
      deletion.error = onDeletion?.(name);
      if (deletion.error) deletion.onerror?.(); else deletion.onsuccess?.();
    });
    return deletion;
  } });
  return deleted;
}
const abandoned = 'gotty-session-00000000-0000-4000-8000-000000000000';
const blocked = 'gotty-session-00000000-0000-4000-8000-000000000001';
const refused = 'gotty-session-00000000-0000-4000-8000-000000000002';
const refuse = () => { throw new DOMException('Locks are unavailable here.', 'SecurityError'); };

/** Calling a held name's function takes that lock back, as Safari does with a page it keeps for the Back button. */
function lockManager() {
  const held = new Map<string, () => void>();
  async function grant(name: string, action: LockGrantedCallback<unknown>) {
    if (held.has(name)) return action(null);
    const lost = new Promise<never>((_, reject) => held.set(name, () => reject(new DOMException('The page is going away.', 'AbortError'))));
    try { return await Promise.race([action({ name, mode: 'exclusive' }), lost]); } finally { held.delete(name); }
  }
  const request = ((name: string, _options: LockOptions, action: LockGrantedCallback<unknown>) =>
    name === refused ? refuse() : grant(name, action)) as LockManager['request'];
  return { held, request };
}
const settled = () => new Promise(resolve => setImmediate(resolve));

test('a browser store that cannot hold a lock keeps the name that no other tab deletes', async t => {
  for (const [label, request] of [['no Web Locks', undefined], ['refused lock', async () => refuse()], ['throwing request', refuse]] as const) {
    await t.test(label, async t => {
      const deleted = browser(t, { request, databases: async () => [{ name: abandoned }] });
      const store = await createBrowserStore(() => assert.fail('This store never held a lock.'));
      assert.match(store.name, /^gotty-[0-9a-f]{8}-/);
      await store.remove();
      assert.deepEqual(deleted, [store.name], 'Without a lock, cleanup cannot tell whether another tab uses a store.');
    });
  }
});

test('a blocked delete reports the pending cleanup and releases the lock for another attempt', async t => {
  const { held, request } = lockManager();
  browser(t, { request, holdOpen: true });
  const store = await createBrowserStore(() => assert.fail('Unexpected lock loss'));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = assert.rejects(store.remove(), { name: 'InvalidStateError', message: /pending/ });
  await settled();
  t.mock.timers.tick(4_999);
  await settled();
  assert.ok(held.has(store.name));
  t.mock.timers.tick(1);
  await pending;
  await settled();
  assert.equal(held.has(store.name), false);
});

test('a browser session opens while cleanup is refused or blocked, and holds its lock until its store is deleted', async t => {
  for (const [label, databases] of [
    ['no enumeration', undefined],
    ['refused enumeration', async () => { throw new DOMException('Denied', 'InvalidStateError'); }],
    ['refused and blocked deletions', async () => [{ name: refused }, { name: blocked }, { name: abandoned }]],
  ] as const) {
    await t.test(label, async t => {
      const { held, request } = lockManager();
      const unlocked: string[] = [];
      const deleted = browser(t, { request, databases, onDeletion(name) { if (!held.has(name)) unlocked.push(name); return undefined; } });
      const store = await createBrowserStore(() => assert.fail('The browser never took this lock back.'));
      assert.match(store.name, /^gotty-session-/);
      assert.ok(held.has(store.name));
      await settled();
      assert.deepEqual(deleted, label === 'refused and blocked deletions' ? [blocked, abandoned] : []);
      await store.remove();
      assert.equal(deleted.at(-1), store.name);
      assert.deepEqual(unlocked, [], 'Another tab could use a store that is deleted without its lock.');
      await settled();
      assert.ok(!held.has(store.name));
    });
  }
});

test('a browser store whose deletion fails frees its lock for a later cleanup', async t => {
  const { held, request } = lockManager();
  const failure = new DOMException('The disk is unavailable.', 'UnknownError');
  browser(t, { request, onDeletion: () => failure });
  const store = await createBrowserStore(() => assert.fail('The browser never took this lock back.'));
  await assert.rejects(store.remove(), error => error === failure);
  await settled();
  assert.ok(!held.has(store.name));
});

test('a browser store reports the lock that the browser takes back', async t => {
  const { held, request } = lockManager();
  const deleted = browser(t, { request });
  let lost = 0;
  const store = await createBrowserStore(() => { lost++; });
  held.get(store.name)?.();
  await settled();
  assert.equal(lost, 1);
  await store.remove();
  assert.deepEqual(deleted, [store.name], 'The ended session still removes its own store.');
});
