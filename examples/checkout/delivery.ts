type Order = { id: string; account: string };
// A recipient-bound React checkout uses an array key. A classic checkout uses its origin string.
export type DeliveryScope = string | [network: 'testnet', host: string, recipientId: string];
export type DeliveredFile = { noteId: string; bytes: Uint8Array };
type StoredFile = DeliveredFile & { origin: DeliveryScope; account: string; requestId: string; acknowledged: boolean };
export type DeliveryRecord = Pick<StoredFile, 'requestId' | 'noteId' | 'acknowledged'>;

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const opening = indexedDB.open('gotty-merchant-private-deliveries', 1);
    opening.onupgradeneeded = () => {
      const files = opening.result.createObjectStore('files', { keyPath: ['origin', 'account', 'requestId'] });
      files.createIndex('byAccount', ['origin', 'account']);
    };
    opening.onerror = () => reject(opening.error);
    opening.onsuccess = () => resolve(opening.result);
  });
}

async function transaction<T>(mode: IDBTransactionMode, signal: AbortSignal,
  start: (files: IDBObjectStore, result: (value: T) => void, fail: (reason: Error) => void) => void,
): Promise<T> {
  signal.throwIfAborted();
  const db = await openDatabase();
  try {
    signal.throwIfAborted();
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction('files', mode, mode === 'readwrite' ? { durability: 'strict' } : undefined);
      let value: T;
      let error: Error | undefined;
      const abort = () => {
        try { tx.abort(); } catch { /* The transaction may have just committed. */ }
      };
      signal.addEventListener('abort', abort, { once: true });
      tx.oncomplete = () => {
        signal.removeEventListener('abort', abort);
        if (signal.aborted) reject(signal.reason);
        else resolve(value);
      };
      tx.onabort = () => { signal.removeEventListener('abort', abort); reject(signal.reason ?? error ?? tx.error ?? new Error('Note storage was interrupted.')); };
      start(tx.objectStore('files'), next => { value = next; }, reason => { error = reason; tx.abort(); });
    });
  } finally { db.close(); }
}

export function saveDelivery(origin: DeliveryScope, order: Order, file: DeliveredFile, signal: AbortSignal) {
  if (!/^0x[0-9a-f]{64}$/.test(file.noteId) || !file.bytes.length || file.bytes.length > 64 * 1024) {
    throw new Error('The host returned an invalid private note file.');
  }
  const bytes = Uint8Array.from(file.bytes);
  return transaction<void>('readwrite', signal, (files, done, fail) => {
    const read = files.get([origin, order.account, order.id]);
    read.onsuccess = () => {
      const existing: StoredFile | undefined = read.result;
      if (existing) {
        if (existing.noteId !== file.noteId || existing.bytes.length !== bytes.length ||
            !existing.bytes.every((b, i) => b === bytes[i])) {
          fail(new Error('A different private note was already saved for this order.'));
          return;
        }
      } else {
        files.add({ origin, account: order.account, requestId: order.id, noteId: file.noteId, bytes, acknowledged: false });
      }
      done();
    };
  });
}

/** Only mark a file acknowledged after the host has returned its delivery receipt. */
export function acknowledgeDelivery(origin: DeliveryScope, order: Order, signal: AbortSignal) {
  return transaction<boolean>('readwrite', signal, (files, done) => {
    const read = files.get([origin, order.account, order.id]);
    read.onsuccess = () => {
      const saved: StoredFile | undefined = read.result;
      if (saved && !saved.acknowledged) files.put({ ...saved, acknowledged: true });
      done(Boolean(saved));
    };
  });
}

export function listDeliveries(origin: string, account: string, signal: AbortSignal) {
  return transaction<DeliveryRecord[]>('readonly', signal, (files, done) => {
    const list: DeliveryRecord[] = [];
    const read = files.index('byAccount').openCursor(IDBKeyRange.only([origin, account]));
    read.onsuccess = () => {
      const cursor = read.result;
      if (!cursor) { done(list); return; }
      const { requestId, noteId, acknowledged } = cursor.value as StoredFile;
      list.push({ requestId, noteId, acknowledged });
      cursor.continue();
    };
  });
}

export function readDelivery(origin: DeliveryScope, order: Order, signal: AbortSignal) {
  return transaction<DeliveryRecord | undefined>('readonly', signal, (files, done) => {
    const read = files.get([origin, order.account, order.id]);
    read.onsuccess = () => {
      const saved: StoredFile | undefined = read.result;
      done(saved && { requestId: saved.requestId, noteId: saved.noteId, acknowledged: saved.acknowledged });
    };
  });
}

export async function downloadDelivery(origin: DeliveryScope, order: Order, signal: AbortSignal) {
  const saved = await transaction<StoredFile | undefined>('readonly', signal, (files, done) => {
    const read = files.get([origin, order.account, order.id]);
    read.onsuccess = () => done(read.result);
  });
  signal.throwIfAborted();
  if (!saved) throw new Error('This private note file is no longer saved in this browser.');
  const url = URL.createObjectURL(new Blob([Uint8Array.from(saved.bytes)], { type: 'application/octet-stream' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = saved.noteId + '.miden';
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
