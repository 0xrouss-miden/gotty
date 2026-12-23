import type { OperationHandle } from '@gotty/miden';
import { mergeOperationHandle, parseOperationHandle } from '@gotty/miden/operations';

function openTransfers(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('gotty-example-transfers-testnet', 1);
    request.onupgradeneeded = () => {
      const store = request.result.createObjectStore('transfers', { keyPath: ['wallet', 'operation.accountId', 'operation.proposalId'] });
      store.createIndex('byAccount', ['wallet', 'operation.accountId']);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export async function readTransfers(address: string, accountId: string): Promise<OperationHandle[]> {
  const db = await openTransfers();
  try {
    const rows = await new Promise<{ operation: unknown }[]>((resolve, reject) => {
      const read = db.transaction('transfers').objectStore('transfers').index('byAccount').getAll([address.toLowerCase(), accountId]);
      read.onsuccess = () => resolve(read.result);
      read.onerror = () => reject(read.error);
    });
    return rows.map(row => parseOperationHandle(row.operation, accountId)).sort((a, b) => b.nonce - a.nonce);
  } finally { db.close(); }
}

/** Serialize the read and merge across tabs. A late review must never replace a saved transaction. */
export async function saveTransfer(address: string, handle: OperationHandle, signal: AbortSignal): Promise<OperationHandle> {
  const wallet = address.toLowerCase();
  const db = await openTransfers();
  try {
    signal.throwIfAborted();
    return await new Promise<OperationHandle>((resolve, reject) => {
      const tx = db.transaction('transfers', 'readwrite', { durability: 'strict' });
      const store = tx.objectStore('transfers');
      const read = store.get([wallet, handle.accountId, handle.proposalId]);
      let saved: OperationHandle, failure: unknown;
      const abort = () => { try { tx.abort(); } catch { /* Already committed. */ } };
      signal.addEventListener('abort', abort, { once: true });
      tx.oncomplete = () => { signal.removeEventListener('abort', abort); resolve(saved); };
      tx.onabort = () => { signal.removeEventListener('abort', abort); reject(failure ?? signal.reason ?? tx.error); };
      read.onsuccess = () => {
        try {
          const previous: OperationHandle | undefined = read.result?.operation;
          saved = mergeOperationHandle(previous, handle);
          if (!previous || previous.txId !== saved.txId) store.put({ wallet, operation: saved });
        } catch (error) { failure = error; tx.abort(); }
      };
    });
  } finally { db.close(); }
}
