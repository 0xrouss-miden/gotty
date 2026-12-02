import type { PaymentRequestStatus } from '@gotty/miden/dapp';

export type Invoice = {
  id: string;
  host: string;
  payer: string;
  title: string;
  recipient: string;
  faucetId: string;
  amount: number;
  createdAt: number;
  status: PaymentRequestStatus;
  transactionId?: string;
};

type Key = Pick<Invoice, 'host' | 'payer' | 'id'>;

async function withStore<T>(write: boolean, action: (store: IDBObjectStore, result: (value: T) => void) => void): Promise<T> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open('gotty-adapter-invoices-v1', 1);
    open.onupgradeneeded = () => {
      const invoices = open.result.createObjectStore('invoices', { keyPath: ['host', 'payer', 'id'] });
      invoices.createIndex('byPayer', ['host', 'payer']);
    };
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction('invoices', write ? 'readwrite' : 'readonly', write ? { durability: 'strict' } : undefined);
      let value: T;
      tx.oncomplete = () => resolve(value);
      tx.onabort = () => reject(tx.error ?? new Error('Invoice storage was interrupted.'));
      action(tx.objectStore('invoices'), next => { value = next; });
    });
  } finally { db.close(); }
}

export function saveInvoice(invoice: Invoice) {
  return withStore<void>(true, store => { store.add(invoice); });
}

export function readInvoices(host: string, payer: string) {
  return withStore<Invoice[]>(false, (store, result) => {
    const query = store.index('byPayer').getAll([host, payer]);
    query.onsuccess = () => result((query.result as Invoice[]).sort((a, b) => b.createdAt - a.createdAt));
  });
}

export function recordStatus(key: Key, status: PaymentRequestStatus, txId?: string) {
  return withStore<void>(true, store => {
    const query = store.get([key.host, key.payer, key.id]);
    query.onsuccess = () => {
      const invoice: Invoice | undefined = query.result;
      if (!invoice) { store.transaction.abort(); return; }
      // A late timeout or read cannot replace a previously verified receipt.
      const transactionId = status.status === 'included' ? status.txId : txId ?? invoice.transactionId;
      if (invoice.transactionId && transactionId !== invoice.transactionId) { store.transaction.abort(); return; }
      if (invoice.status.status !== 'included') store.put({ ...invoice, status, transactionId });
    };
  });
}
