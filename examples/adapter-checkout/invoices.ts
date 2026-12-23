import { isPaymentRequestId, toTestnetAccountId, type PaymentRequestStatus } from '@gotty/miden/dapp';
import type { DeliveryScope } from '../checkout/delivery';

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

type Key = Pick<Invoice, 'host' | 'payer' | 'recipient' | 'id'>;

const payments = 'gotty-adapter-invoices-v1';
export const privatePayments = 'gotty-adapter-testnet-recipient-invoices-v1';
export const payouts = 'gotty-adapter-testnet-payouts-v1';
export type Payout = Invoice & { noteId: string; digest: string };

function privateScope(host: string, payer: string, recipient: string): [host: string, payerId: string, recipientId: string] {
  return [new URL(host).origin, toTestnetAccountId(payer), toTestnetAccountId(recipient)];
}

function invoiceKey({ host, payer, recipient, id }: Key, database: string): IDBValidKey[] {
  return database === privatePayments ? [privateScope(host, payer, recipient), id] : [host, payer, id];
}

export function privateDeliveryKey({ host, payer, recipient, id }: Key) {
  const [origin, account, pin] = privateScope(host, payer, recipient);
  const scope: DeliveryScope = ['testnet', origin, pin];
  return { scope, order: { id, account } };
}

async function withStore<T>(write: boolean, action: (store: IDBObjectStore, result: (value: T) => void) => void, database = payments): Promise<T> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open(database, database === payouts ? 2 : 1);
    open.onupgradeneeded = event => {
      const keyPath = database === privatePayments ? ['scope', 'id'] : ['host', 'payer', 'id'];
      const invoices = event.oldVersion === 0
        ? open.result.createObjectStore('invoices', { keyPath })
        : open.transaction!.objectStore('invoices');
      if (database === privatePayments) invoices.createIndex('byRecipient', 'scope');
      else if (event.oldVersion === 0) invoices.createIndex('byPayer', ['host', 'payer']);
      if (database === payouts) {
        if (invoices.indexNames.contains('byNote')) invoices.deleteIndex('byNote');
        invoices.createIndex('byNote', ['host', 'payer', 'noteId']);
      }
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

export function saveInvoice(invoice: Invoice, database = payments) {
  if (!isPaymentRequestId(invoice.id)) throw new Error('Choose a valid payment request ID.');
  const row = database === privatePayments ? { ...invoice, scope: privateScope(invoice.host, invoice.payer, invoice.recipient) } : invoice;
  return withStore<void>(true, store => { store.add(row); }, database);
}

export function readInvoices<T extends Invoice = Invoice>(host: string, payer: string, database = payments, recipient?: string) {
  const scope = database === privatePayments && recipient ? privateScope(host, payer, recipient) : undefined;
  if (database === privatePayments && !scope) return Promise.resolve<T[]>([]);
  return withStore<T[]>(false, (store, result) => {
    const query = scope ? store.index('byRecipient').getAll(scope)
      : store.index('byPayer').getAll([host, payer]);
    query.onsuccess = () => result((query.result as T[]).sort((a, b) => b.createdAt - a.createdAt));
  }, database);
}

export function readInvoice(key: Key, database = payments) {
  return withStore<Invoice | undefined>(false, (store, result) => {
    const read = store.get(invoiceKey(key, database));
    read.onsuccess = () => result(read.result);
  }, database);
}

export function sameTerms(a: Invoice, b: Invoice) {
  return a.id === b.id && a.host === b.host && a.payer === b.payer && a.title === b.title &&
    a.recipient === b.recipient && a.faucetId === b.faucetId && a.amount === b.amount &&
    (!('digest' in b) || ('digest' in a && a.digest === b.digest && a.noteId === b.noteId));
}

export function recordStatus(key: Invoice, status: PaymentRequestStatus, txId?: string, database = payments) {
  return withStore<void>(true, store => {
    const query = store.get(invoiceKey(key, database));
    query.onsuccess = () => {
      const invoice: Invoice | undefined = query.result;
      if (!invoice || !sameTerms(invoice, key)) { store.transaction.abort(); return; }
      // A late timeout or read cannot replace a previously verified receipt.
      const transactionId = status.status === 'included' ? status.txId : txId ?? invoice.transactionId;
      if (invoice.transactionId && transactionId !== invoice.transactionId) { store.transaction.abort(); return; }
      if (invoice.status.status === 'included') return;
      const privateOrder = database === payouts || database === privatePayments;
      if (privateOrder && status.status === 'denied' && ['confirmed', 'expired', 'replaced'].includes(invoice.status.status)) return;
      if (privateOrder && ['confirmed', 'denied', 'expired', 'replaced'].includes(invoice.status.status) &&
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

export function deniedWithoutTransaction(row: Payout) {
  return row.status.status === 'denied' && !row.transactionId;
}

// Read every attempt and reserve in one transaction, including across tabs.
export function reservePayout(payout: Payout, restoring: boolean, verifiedDenials: ReadonlySet<string>) {
  if (!isPaymentRequestId(payout.id)) throw new Error('Choose a valid payout request ID.');
  return withStore<void>(true, store => {
    const read = store.index('byNote').getAll([payout.host, payout.payer, payout.noteId]);
    read.onsuccess = () => {
      const attempts: Payout[] = read.result;
      const verified = (row: Payout) => deniedWithoutTransaction(row) && verifiedDenials.has(row.id);
      if (!restoring) {
        if (attempts.every(verified)) store.add(payout);
        else store.transaction.abort();
        return;
      }
      const original = attempts.find(row => row.id === payout.id);
      if (!original || original.status.status !== 'unknown' || original.transactionId || !sameTerms(original, payout) ||
          attempts.some(row => row.id !== payout.id && !verified(row))) store.transaction.abort();
    };
  }, payouts);
}

// The invoice is durable in IndexedDB. This tab remembers only which one was open.
export function invoiceSelection(host: string, payer: string, id?: string, kind: 'payment' | 'payout' = 'payment', privateRecipient?: string): string | null {
  const key = privateRecipient === undefined
    ? JSON.stringify([kind === 'payout' ? 'gotty:adapter:selected-payout' : 'gotty:adapter:selected', host, payer])
    : JSON.stringify(['gotty:adapter:selected-private:testnet', ...privateScope(host, payer, privateRecipient)]);
  try {
    if (id !== undefined) sessionStorage.setItem(key, id);
    return sessionStorage.getItem(key);
  } catch { return null; }
}
