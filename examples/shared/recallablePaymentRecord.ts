import type { OperationHandle } from '@gotty/miden';
import { mergeOperationHandle, parseOperationHandle } from './operationHandle';

const format = 'gotty-recallable-payment-v1';
export type FundingRecord = Readonly<{ format: typeof format; operation: OperationHandle; noteId: string }>;

export function fundingRecord(operation: unknown, noteId: string, accountId: string): FundingRecord {
  if (!/^0x[0-9a-f]{64}$/.test(noteId)) throw new Error('Choose a funding record with its original note ID.');
  return { format, operation: parseOperationHandle(operation, accountId), noteId };
}

export async function importFundingRecord(file: File, accountId: string): Promise<FundingRecord> {
  if (!file.size || file.size > 4096) throw new Error('Choose a funding record of up to 4 KiB.');
  const raw: unknown = JSON.parse(await file.text());
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !('format' in raw) || raw.format !== format ||
      !('operation' in raw) || !('noteId' in raw) || typeof raw.noteId !== 'string' ||
      Object.keys(raw).some(key => !['format', 'operation', 'noteId'].includes(key))) {
    throw new Error('Choose a recallable payment funding record.');
  }
  return fundingRecord(raw.operation, raw.noteId, accountId);
}

function openPayments(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('gotty-recallable-payments-testnet', 1);
    open.onupgradeneeded = () => {
      const store = open.result.createObjectStore('payments', { keyPath: ['wallet', 'operation.accountId', 'operation.proposalId'] });
      store.createIndex('byAccount', ['wallet', 'operation.accountId']);
    };
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
}

export async function savedFundingRecords(wallet: string, accountId: string): Promise<FundingRecord[]> {
  const db = await openPayments();
  try {
    return await new Promise<FundingRecord[]>((resolve, reject) => {
      const read = db.transaction('payments').objectStore('payments').index('byAccount').getAll([wallet.toLowerCase(), accountId]);
      read.onsuccess = () => {
        try { resolve(read.result.map(row => fundingRecord(row.operation, row.noteId, accountId))); }
        catch (error) { reject(error); }
      };
      read.onerror = () => reject(read.error);
    });
  } finally { db.close(); }
}

/** Preserve the original note and any transaction ID recorded by another tab. */
export async function saveFundingRecord(walletAddress: string, record: FundingRecord, signal: AbortSignal): Promise<FundingRecord> {
  signal.throwIfAborted();
  const wallet = walletAddress.toLowerCase(), { accountId, proposalId } = record.operation;
  const db = await openPayments();
  try {
    signal.throwIfAborted();
    return await new Promise<FundingRecord>((resolve, reject) => {
      const tx = db.transaction('payments', 'readwrite', { durability: 'strict' });
      const store = tx.objectStore('payments');
      const read = store.get([wallet, accountId, proposalId]);
      let saved: FundingRecord, failure: unknown;
      const abort = () => { try { tx.abort(); } catch { /* Already committed. */ } };
      signal.addEventListener('abort', abort, { once: true });
      tx.oncomplete = () => { signal.removeEventListener('abort', abort); resolve(saved); };
      tx.onabort = () => { signal.removeEventListener('abort', abort); reject(failure ?? signal.reason ?? tx.error); };
      read.onsuccess = () => {
        try {
          const previous: FundingRecord | undefined = read.result;
          if (previous && previous.noteId !== record.noteId) throw new Error('The saved creation has a different note ID.');
          saved = fundingRecord(mergeOperationHandle(previous?.operation, record.operation), record.noteId, accountId);
          if (!previous || previous.operation.txId !== saved.operation.txId) store.put({ wallet, ...saved });
        } catch (error) { failure = error; tx.abort(); }
      };
    });
  } finally { db.close(); }
}
