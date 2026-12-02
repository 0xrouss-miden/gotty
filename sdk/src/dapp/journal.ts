import type { OperationHandle, OperationUpdate } from '../miden/types.ts';

export type PaymentRequestKey = Readonly<{ origin: string; network: 'testnet'; accountId: string; requestId: string }>;
export type SavedPayment = Readonly<{ fingerprint: string; operation?: OperationHandle; denied?: true }>;

/** Storage belongs to the wallet host. Reservations must be atomic across its tabs. */
export interface PaymentJournal {
  get(key: PaymentRequestKey): Promise<SavedPayment | undefined>;
  reserve(key: PaymentRequestKey, fingerprint: string, operation: OperationHandle): Promise<boolean>;
  markDenied(key: PaymentRequestKey, proposalId: string): Promise<void>;
  onOperationUpdate: OperationUpdate;
}

type Row = PaymentRequestKey & SavedPayment;
const storeName = 'payments';
const keyParts = (key: PaymentRequestKey) => [key.origin, key.network, key.accountId, key.requestId];

function openJournal(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('gotty-dapp-payments-v1', 1);
    request.onupgradeneeded = () => {
      const store = request.result.createObjectStore(storeName, { keyPath: ['origin', 'network', 'accountId', 'requestId'] });
      store.createIndex('proposal', ['network', 'accountId', 'operation.guardianCommitment', 'operation.proposalId'], { unique: true });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function transaction<T>(mode: IDBTransactionMode, initial: T,
  run: (store: IDBObjectStore, result: (value: T) => void, fail: (reason: unknown) => void) => void): Promise<T> {
  const db = await openJournal();
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(storeName, mode);
      let value = initial, reason: unknown;
      tx.oncomplete = () => resolve(value);
      tx.onabort = () => reject(reason ?? tx.error ?? new Error('The payment journal transaction aborted.'));
      const fail = (error: unknown) => { reason = error; tx.abort(); };
      try { run(tx.objectStore(storeName), next => { value = next; }, fail); }
      catch (error) { fail(error); }
    });
  } finally { db.close(); }
}

/** Creates storage lazily at the host's origin. Pass its checkpoint hook to connectMiden. */
export function createPaymentJournal(): PaymentJournal {
  return {
    get(key) {
      return transaction<SavedPayment | undefined>('readonly', undefined, (store, result) => {
        const request = store.get(keyParts(key));
        request.onsuccess = () => {
          const row = request.result as Row | undefined;
          if (row) result({ fingerprint: row.fingerprint, operation: row.operation, denied: row.denied });
        };
      });
    },
    async reserve(key, fingerprint, operation) {
      if (key.accountId !== operation.accountId || key.network !== operation.network) throw new Error('The payment belongs to a different account.');
      try {
        return await transaction('readwrite', true, store => { store.add({ ...key, fingerprint, operation } satisfies Row); });
      } catch (error) {
        if (error instanceof DOMException && error.name === 'ConstraintError') return false;
        throw error;
      }
    },
    markDenied(key, proposalId) {
      return transaction('readwrite', undefined, store => {
        const read = store.get(keyParts(key));
        read.onsuccess = () => {
          const row = read.result as Row | undefined;
          if (row?.operation?.proposalId === proposalId && !row.operation.txId) {
            store.put({ ...key, fingerprint: row.fingerprint, denied: true } satisfies Row);
          }
        };
      });
    },
    async onOperationUpdate(handle, signal) {
      signal.throwIfAborted();
      if (!handle.txId) return; // The initial handle is already durable before the wallet is invoked.
      await transaction('readwrite', undefined, (store, _result, fail) => {
        const read = store.index('proposal').get([handle.network, handle.accountId, handle.guardianCommitment, handle.proposalId]);
        read.onsuccess = () => {
          const row = read.result as Row | undefined;
          if (!row?.operation) return; // The host can use the same session for its own payments.
          const earlier = row.operation;
          if (earlier.nonce !== handle.nonce || earlier.scanFrom !== handle.scanFrom || earlier.approvalExpiresAt !== handle.approvalExpiresAt ||
              (earlier.txId && (earlier.txId !== handle.txId || earlier.txExpiresAt !== handle.txExpiresAt))) {
            fail(new Error('The transaction checkpoint differs from the original payment.'));
            return;
          }
          store.put({ ...row, operation: handle } satisfies Row);
        };
      });
      signal.throwIfAborted();
    },
  };
}
