const prefix = 'gotty-session-';
const sessionName = /^gotty-session-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

function deleteDatabase(name: string): Promise<void> {
  let blocked: ReturnType<typeof setTimeout> | undefined;
  return new Promise<void>((resolve, reject) => {
    const deletion = indexedDB.deleteDatabase(name);
    deletion.onsuccess = () => resolve();
    deletion.onerror = () => reject(deletion.error);
    // A worker can still be releasing its connection. Keep the lock and await this
    // same request, but bound the wait if another tab keeps its connection open.
    deletion.onblocked = () => {
      blocked ??= setTimeout(() => reject(new DOMException(
        'Another connection is holding the Miden session database open. Deletion is still pending.', 'InvalidStateError')), 5_000);
    };
  }).finally(() => clearTimeout(blocked));
}

/** Resolve to a release function once this page holds the lock. The browser can still take it back, which runs onLost. */
function hold(name: string, onLost: () => void): Promise<() => void> {
  return new Promise((granted, refused) => {
    let failed: (error: unknown) => void = refused;
    navigator.locks.request(name, { ifAvailable: true }, lock => {
      if (!lock) throw new DOMException('The session lock is taken.', 'InvalidStateError');
      failed = onLost;
      return new Promise<void>(release => { granted(release); });
    }).catch(error => failed(error));
  });
}

/** A reload or crash skips close(). The browser frees that session's lock, so its private state can go. */
async function removeAbandoned(): Promise<void> {
  if (typeof indexedDB === 'undefined' || typeof indexedDB.databases !== 'function') return;
  const names = (await indexedDB.databases()).flatMap(({ name }) => name && sessionName.test(name) ? [name] : []);
  await Promise.allSettled(names.map(async name =>
    navigator.locks.request(name, { ifAvailable: true }, lock => lock ? deleteDatabase(name) : undefined)));
}

/**
 * Each session owns one IndexedDB database, including when client creation fails.
 * Safari frees the locks of a page it keeps for the Back button. Another tab can then delete this store,
 * so onLost must end the session.
 */
export async function createSessionStore(onLost: () => void) {
  const id = crypto.randomUUID();
  const release = await hold(prefix + id, onLost).catch(() => undefined);
  // Deleting a database closes it in every tab. Only a store with a lock can be proven abandoned later.
  const name = (release ? prefix : 'gotty-') + id;
  if (release) void removeAbandoned().catch(() => undefined);
  return {
    name,
    async remove(): Promise<void> {
      try { if (typeof indexedDB !== 'undefined') await deleteDatabase(name); }
      finally { release?.(); }
    },
  };
}
