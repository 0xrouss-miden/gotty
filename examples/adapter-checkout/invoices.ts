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
  noteId?: string;
};

type Key = Pick<Invoice, 'host' | 'payer' | 'id'>;

const payments = 'gotty-adapter-invoices-v1';
export const payouts = 'gotty-adapter-testnet-payouts-v1';
export type Payout = Invoice & { noteId: string; digest: string };

async function withStore<T>(write: boolean, action: (store: IDBObjectStore, result: (value: T) => void) => void, database = payments): Promise<T> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open(database, 1);
    open.onupgradeneeded = () => {
      const invoices = open.result.createObjectStore('invoices', { keyPath: ['host', 'payer', 'id'] });
      invoices.createIndex('byPayer', ['host', 'payer']);
      if (database === payouts) invoices.createIndex('byNote', ['host', 'payer', 'noteId'], { unique: true });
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

export function readInvoices<T extends Invoice = Invoice>(host: string, payer: string, database = payments) {
  return withStore<T[]>(false, (store, result) => {
    const query = store.index('byPayer').getAll([host, payer]);
    query.onsuccess = () => result((query.result as T[]).sort((a, b) => b.createdAt - a.createdAt));
  }, database);
}

export function readInvoice(key: Key) {
  return withStore<Invoice | undefined>(false, (store, result) => {
    const read = store.get([key.host, key.payer, key.id]);
    read.onsuccess = () => result(read.result);
  });
}

export function sameTerms(a: Invoice, b: Invoice) {
  return a.id === b.id && a.host === b.host && a.payer === b.payer && a.title === b.title &&
    a.recipient === b.recipient && a.faucetId === b.faucetId && a.amount === b.amount &&
    (!('digest' in b) || ('digest' in a && a.digest === b.digest && a.noteId === b.noteId));
}

export function recordStatus(key: Invoice, status: PaymentRequestStatus, txId?: string, database = payments) {
  return withStore<void>(true, store => {
    const query = store.get([key.host, key.payer, key.id]);
    query.onsuccess = () => {
      const invoice: Invoice | undefined = query.result;
      if (!invoice || !sameTerms(invoice, key)) { store.transaction.abort(); return; }
      // A late timeout or read cannot replace a previously verified receipt.
      const transactionId = status.status === 'included' ? status.txId : txId ?? invoice.transactionId;
      if (invoice.transactionId && transactionId !== invoice.transactionId) { store.transaction.abort(); return; }
      if (invoice.status.status === 'included') return;
      if (database === payouts && ['confirmed', 'denied', 'expired', 'replaced'].includes(invoice.status.status) &&
          (status.status === 'pending' || status.status === 'unknown') && !txId) return;
      if (transactionId && status.status !== 'included') {
        store.put({ ...invoice, transactionId, status: { status: 'confirmed' } });
      } else {
        store.put({ ...invoice, transactionId, status });
      }
    };
  }, database);
}

/** Attach the verified output without overwriting a concurrent receipt update. */
export function recordOutput(key: Invoice, txHash: string, noteId: string) {
  return withStore<void>(true, store => {
    const query = store.get([key.host, key.payer, key.id]);
    query.onsuccess = () => {
      const invoice: Invoice | undefined = query.result;
      if (!invoice || !sameTerms(invoice, key) || invoice.transactionId !== txHash || (invoice.noteId && invoice.noteId !== noteId)) {
        store.transaction.abort();
        return;
      }
      if (!invoice.noteId) store.put({ ...invoice, noteId });
    };
  });
}

// A second tab opening the same note must use the already saved payout.
export function reservePayout(payout: Payout, restoring: boolean) {
  return withStore<void>(true, store => {
    const read = store.index('byNote').get([payout.host, payout.payer, payout.noteId]);
    read.onsuccess = () => {
      const row: Payout | undefined = read.result;
      if (!restoring && !row) { store.add(payout); return; }
      if (!restoring || !row || !sameTerms(row, payout) || row.transactionId || row.status.status !== 'unknown') {
        store.transaction.abort();
      }
    };
  }, payouts);
}

// The invoice is durable in IndexedDB. This tab remembers only which one was open.
export function invoiceSelection(host: string, payer: string, id?: string, kind: 'payment' | 'payout' = 'payment'): string | null {
  const key = JSON.stringify([kind === 'payout' ? 'gotty:adapter:selected-payout' : 'gotty:adapter:selected', host, payer]);
  try {
    if (id !== undefined) sessionStorage.setItem(key, id);
    return sessionStorage.getItem(key);
  } catch { return null; }
}
