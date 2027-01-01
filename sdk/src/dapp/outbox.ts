import { matchesRecordScope, matchesScope } from '../miden/deployment.ts';
import { matchesDeployment } from '../miden/operation-recovery/deployment.ts';
import { sameReviewedOperation } from '../miden/operation-recovery/handle.ts';
import type { PrivateNoteFile } from '../miden/notes/types.ts';
import type { OperationHandle } from '../miden/operation-recovery/types.ts';
import type { PaymentRequestKey } from './journal.ts';

export type SavedPrivatePayment = Readonly<{
  key: PaymentRequestKey;
  fingerprint: string;
  operation: OperationHandle;
  file: PrivateNoteFile;
  acknowledged?: true;
}>;

/** Store the first file for an order atomically. A conflicting order or proposal must fail. */
export interface PrivatePaymentOutbox {
  get(key: PaymentRequestKey): Promise<SavedPrivatePayment | undefined>;
  save(payment: SavedPrivatePayment, signal: AbortSignal): Promise<void>;
  /** Mark only this exact, previously saved file as received by the merchant. Keep the original. */
  acknowledge(payment: SavedPrivatePayment, signal: AbortSignal): Promise<void>;
}

export const sameDeliveryKey = (a: PaymentRequestKey, b: PaymentRequestKey): boolean =>
  a.origin === b.origin && a.network === b.network && a.genesisCommitment === b.genesisCommitment && a.accountId === b.accountId && a.requestId === b.requestId;

export function copySavedPrivatePayment(payment: SavedPrivatePayment): SavedPrivatePayment {
  return { key: { ...payment.key }, fingerprint: payment.fingerprint, operation: { ...payment.operation },
    file: { ...payment.file, bytes: Uint8Array.from(payment.file.bytes) }, ...(payment.acknowledged && { acknowledged: true }) };
}

export function sameOutboxOperation(a: OperationHandle, b: OperationHandle): boolean {
  return sameReviewedOperation(a, b) && a.txId === b.txId && a.txExpiresAt === b.txExpiresAt;
}

export function samePrivatePayment(a: SavedPrivatePayment, b: SavedPrivatePayment): boolean {
  const left = a.file, right = b.file;
  return sameDeliveryKey(a.key, b.key) && a.fingerprint === b.fingerprint && sameOutboxOperation(a.operation, b.operation) &&
    matchesRecordScope(left, a.key.network) && matchesRecordScope(right, b.key.network) &&
    left.proposalId === right.proposalId && left.noteId === right.noteId && left.senderId === right.senderId &&
    left.recipientId === right.recipientId && left.faucetId === right.faucetId && left.amount === right.amount &&
    left.bytes.length === right.bytes.length && left.bytes.every((byte, i) => byte === right.bytes[i]);
}

const parts = (key: PaymentRequestKey) => [key.origin, key.network, key.accountId, key.requestId];
const table = 'files';

async function open(key: PaymentRequestKey): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (!matchesScope(key)) throw new Error('Invalid payment network.');
    const name = key.network === 'testnet' ? 'gotty-private-payment-outbox-v1' : 'gotty-private-payment-outbox-v2:' + key.genesisCommitment;
    const request = indexedDB.open(name, 1);
    request.onupgradeneeded = () => {
      const store = request.result.createObjectStore(table, { keyPath: ['key.origin', 'key.network', 'key.accountId', 'key.requestId'] });
      store.createIndex('proposal', ['key.network', 'key.accountId', 'operation.guardianCommitment', 'operation.proposalId'], { unique: true });
      store.createIndex('note', ['key.network', 'file.noteId'], { unique: true });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function write(payment: SavedPrivatePayment, acknowledge: boolean, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  const copy = copySavedPrivatePayment(payment);
  if (!matchesRecordScope(copy.file, copy.key.network) || !matchesDeployment(copy.operation, copy.key.network) || copy.key.accountId !== copy.operation.accountId ||
      copy.key.accountId !== copy.file.senderId || copy.operation.proposalId !== copy.file.proposalId) {
    throw new Error('The saved note belongs to a different account or payment.');
  }
  const db = await open(copy.key);
  try {
    signal.throwIfAborted();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(table, 'readwrite', { durability: 'strict' });
      const store = tx.objectStore(table);
      let reason: unknown;
      const abort = () => { try { tx.abort(); } catch { /* The transaction already settled. */ } };
      signal.addEventListener('abort', abort, { once: true });
      tx.oncomplete = () => { signal.removeEventListener('abort', abort); resolve(); };
      tx.onabort = () => { signal.removeEventListener('abort', abort); reject(signal.reason ?? reason ?? tx.error); };
      const read = store.get(parts(copy.key));
      read.onsuccess = () => {
        const previous = read.result as SavedPrivatePayment | undefined;
        if (previous ? !samePrivatePayment(previous, copy) : acknowledge) {
          reason = new Error('The order no longer holds the same private payment file.');
          abort();
        } else if (!previous) {
          store.add({ key: copy.key, fingerprint: copy.fingerprint, operation: copy.operation, file: copy.file });
        } else if (acknowledge && !previous.acknowledged) {
          store.put({ ...previous, acknowledged: true });
        }
      };
    });
    signal.throwIfAborted();
  } finally { db.close(); }
}

/** Durable in this wallet origin's IndexedDB. Applications may use a shared protected outbox across devices. */
export function createPrivatePaymentOutbox(): PrivatePaymentOutbox {
  return {
    async get(input) {
      const key = { ...input };
      const id = parts(key);
      const db = await open(key);
      try {
        return await new Promise<SavedPrivatePayment | undefined>((resolve, reject) => {
          const tx = db.transaction(table);
          const read = tx.objectStore(table).get(id);
          tx.oncomplete = () => {
            const saved = read.result as SavedPrivatePayment | undefined;
            if (saved && (!matchesRecordScope(saved.file, key.network) || !sameDeliveryKey(key, saved.key) || !matchesDeployment(saved.operation, key.network) ||
                saved.operation.accountId !== key.accountId)) return reject(new Error('Invalid payment record.'));
            resolve(saved);
          };
          tx.onabort = () => reject(tx.error);
        });
      } finally { db.close(); }
    },
    save: (payment, signal) => write(payment, false, signal),
    acknowledge: (payment, signal) => write(payment, true, signal),
  };
}
