import type { OperationHandle, RecallableSendReview, RecallReview } from '@gotty/miden';
import { mergeOperationHandle, parseOperationHandle } from '@gotty/miden/operations';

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
    const open = indexedDB.open('gotty-recallable-payments-testnet', 2);
    open.onupgradeneeded = event => {
      const keyPath = ['wallet', 'operation.accountId', 'operation.proposalId'];
      if (event.oldVersion === 0) {
        const payments = open.result.createObjectStore('payments', { keyPath });
        payments.createIndex('byAccount', ['wallet', 'operation.accountId']);
      }
      const attempts = open.result.createObjectStore('recoveries', { keyPath });
      attempts.createIndex('byFunding', ['wallet', 'funding.operation.accountId', 'funding.operation.guardianCommitment', 'funding.operation.proposalId', 'funding.noteId']);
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

export function mergeFunding(previous: FundingRecord | undefined, record: FundingRecord): FundingRecord {
  if (previous && previous.noteId !== record.noteId) throw new Error('The saved creation has a different note ID.');
  return fundingRecord(mergeOperationHandle(previous?.operation, record.operation), record.noteId, record.operation.accountId);
}

type Checkpoint = { funding: FundingRecord; attempt?: OperationHandle };

function recoveryHandle(value: unknown, record: FundingRecord): OperationHandle {
  const handle = parseOperationHandle(value, record.operation.accountId);
  if (handle.guardianCommitment !== record.operation.guardianCommitment || handle.proposalId === record.operation.proposalId) {
    throw new Error('The recovery operation does not match this payment.');
  }
  return handle;
}

export async function savedRecoveryAttempts(wallet: string, record: FundingRecord): Promise<OperationHandle[]> {
  const { accountId, guardianCommitment, proposalId } = record.operation;
  const db = await openPayments();
  try {
    return await new Promise<OperationHandle[]>((resolve, reject) => {
      const read = db.transaction('recoveries').objectStore('recoveries').index('byFunding')
        .getAll([wallet.toLowerCase(), accountId, guardianCommitment, proposalId, record.noteId]);
      read.onsuccess = () => {
        try {
          resolve(read.result.map(row => {
            mergeFunding(row.funding, record);
            return recoveryHandle(row.operation, record);
          }));
        } catch (error) { reject(error); }
      };
      read.onerror = () => reject(read.error);
    });
  } finally { db.close(); }
}

/** Commit the immutable funding link and this attempt's monotonically enriched handle together. */
async function saveCheckpoint(walletAddress: string, record: FundingRecord, signal: AbortSignal, attempt?: OperationHandle): Promise<Checkpoint> {
  signal.throwIfAborted();
  const wallet = walletAddress.toLowerCase(), { accountId, proposalId } = record.operation;
  const db = await openPayments();
  try {
    signal.throwIfAborted();
    return await new Promise<Checkpoint>((resolve, reject) => {
      const tx = db.transaction(attempt ? ['payments', 'recoveries'] : 'payments', 'readwrite', { durability: 'strict' });
      const store = tx.objectStore('payments');
      const read = store.get([wallet, accountId, proposalId]);
      let saved: FundingRecord, savedAttempt: OperationHandle | undefined, failure: unknown;
      const abort = () => { try { tx.abort(); } catch { /* Already committed. */ } };
      signal.addEventListener('abort', abort, { once: true });
      tx.oncomplete = () => { signal.removeEventListener('abort', abort); resolve({ funding: saved, attempt: savedAttempt }); };
      tx.onabort = () => { signal.removeEventListener('abort', abort); reject(failure ?? signal.reason ?? tx.error); };
      read.onsuccess = () => {
        try {
          const previous: FundingRecord | undefined = read.result;
          saved = mergeFunding(previous, record);
          if (!previous || previous.operation.txId !== saved.operation.txId) store.put({ wallet, ...saved });
          if (attempt) {
            const recoveries = tx.objectStore('recoveries');
            const stored = recoveries.get([wallet, accountId, attempt.proposalId]);
            stored.onsuccess = () => {
              try {
                const old = stored.result;
                if (old) mergeFunding(old.funding, saved);
                savedAttempt = mergeOperationHandle(old?.operation, recoveryHandle(attempt, saved));
                if (!old || old.operation.txId !== savedAttempt.txId || old.funding.operation.txId !== saved.operation.txId) {
                  recoveries.put({ wallet, funding: saved, operation: savedAttempt });
                }
              } catch (error) { failure = error; tx.abort(); }
            };
          }
        } catch (error) { failure = error; tx.abort(); }
      };
    });
  } finally { db.close(); }
}

/** A connection only checkpoints operations prepared in its own recallable-payment panel. */
export function createRecallJournal(wallet: string) {
  const tracked = new Map<string, { funding: FundingRecord; review: OperationHandle; recovery: boolean }>();
  return {
    track(funding: FundingRecord, review: RecallableSendReview | RecallReview) {
      const previous = tracked.get(review.id);
      const recovery = review.kind === 'recall';
      if (previous) {
        mergeFunding(previous.funding, funding);
        mergeOperationHandle(previous.review, review.operation);
        if (previous.recovery !== recovery) throw new Error('The reviewed operation changed.');
      }
      tracked.set(review.id, { funding, review: review.operation, recovery });
    },
    async update(handle: OperationHandle, signal: AbortSignal) {
      const entry = tracked.get(handle.proposalId);
      if (!entry) return;
      const original = mergeOperationHandle(entry.review, handle);
      return entry.recovery ? saveCheckpoint(wallet, entry.funding, signal, original)
        : saveCheckpoint(wallet, fundingRecord(original, entry.funding.noteId, original.accountId), signal);
    },
  };
}
export type RecallJournal = ReturnType<typeof createRecallJournal>;
