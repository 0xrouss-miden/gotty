import { sameReviewedOperation } from '../miden/operation-recovery/handle.ts';
import type { OperationHandle, OperationUpdate } from '../miden/operation-recovery/types.ts';

export type PaymentRequestKey = Readonly<{ origin: string; network: 'testnet'; accountId: string; requestId: string }>;
export type SavedPayment = Readonly<{ fingerprint: string; operation?: OperationHandle; denied?: true }>;
export type PaymentDecision = { denied: true } | { operation: OperationHandle };

/** Storage belongs to the wallet host. Reservations must be atomic across its tabs. */
export interface PaymentJournal {
  get(key: PaymentRequestKey): Promise<SavedPayment | undefined>;
  /** Atomically record the first wallet decision. A denial can be a user refusal or a locally rejected payout.
   * Return false when this order or proposal has already been reserved. */
  decide(key: PaymentRequestKey, fingerprint: string, decision: PaymentDecision): Promise<boolean>;
  /** Atomically close this exact unsigned reservation after a confirmed offline spending refusal. */
  denyUnsigned?(key: PaymentRequestKey, fingerprint: string, operation: OperationHandle, signal: AbortSignal): Promise<boolean>;
  onOperationUpdate: OperationUpdate;
}

type Row = PaymentRequestKey & SavedPayment;
type Reservation = { key: PaymentRequestKey; fingerprint: string; operation: OperationHandle; checkpointed?: boolean };
// The initial reservation already contains the proposal. Reading it back by itself
// cannot tell us whether connectMiden actually called this journal before signing.
const sessionReservations = new WeakMap<OperationUpdate, Map<string, Reservation>>();

export function checkJournalConnection(journal: PaymentJournal, proposalId: string) {
  const reservations = sessionReservations.get(journal.onOperationUpdate);
  if (reservations && !reservations.get(proposalId)?.checkpointed) {
    throw new Error('Pass the same payment journal to connectMiden.onOperationUpdate and attachPaymentFrame.');
  }
}
const storeName = 'payments';
const keyParts = (key: PaymentRequestKey) => [key.origin, key.network, key.accountId, key.requestId];

function matchesReservation(row: Row | undefined, reservation: Reservation): row is Row & { operation: OperationHandle } {
  const { operation, fingerprint } = reservation;
  return !!row?.operation && !row.denied && row.fingerprint === fingerprint && sameReviewedOperation(row.operation, operation) &&
    (row.operation.txId === undefined) === (row.operation.txExpiresAt === undefined) &&
    (!operation.txId || (operation.txId === row.operation.txId && operation.txExpiresAt === row.operation.txExpiresAt));
}

/** A known order's row was lost. Its fingerprint stays at the wallet origin. */
export class UnavailableReservation extends Error {
  readonly fingerprint: string;
  constructor(fingerprint: string) {
    super('The saved checkout reservation is missing or has changed.');
    this.fingerprint = fingerprint;
  }
}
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
      const tx = mode === 'readwrite' ? db.transaction(storeName, mode, { durability: 'strict' }) : db.transaction(storeName, mode);
      let value = initial, reason: unknown;
      tx.oncomplete = () => resolve(value);
      tx.onabort = () => reject(reason ?? tx.error ?? new Error('The payment journal transaction aborted.'));
      const fail = (error: unknown) => { reason = error; tx.abort(); };
      try { run(tx.objectStore(storeName), next => { value = next; }, fail); }
      catch (error) { fail(error); }
    });
  } finally { db.close(); }
}

/** Use one instance per wallet session for both the frame and connectMiden. Tabs share the durable rows. */
export function createPaymentJournal(): PaymentJournal {
  const byOrder = new Map<string, Reservation>();
  const byProposal = new Map<string, Reservation>();
  const journal: PaymentJournal = {
    get(key) {
      const parts = keyParts(key);
      return transaction<SavedPayment | undefined>('readonly', undefined, (store, result, fail) => {
        const request = store.get(parts);
        request.onsuccess = () => {
          const row = request.result as Row | undefined;
          const reservation = byOrder.get(JSON.stringify(parts));
          if (reservation && !matchesReservation(row, reservation)) return fail(new UnavailableReservation(reservation.fingerprint));
          if (row) result({ fingerprint: row.fingerprint, operation: row.operation, denied: row.denied });
        };
      });
    },
    async decide(key, fingerprint, decision) {
      const orderId = JSON.stringify(keyParts(key));
      const reservation = 'operation' in decision ? { key: { ...key }, fingerprint, operation: { ...decision.operation } } : undefined;
      if (reservation && (key.accountId !== reservation.operation.accountId || key.network !== reservation.operation.network)) {
        throw new Error('The payment belongs to a different account.');
      }
      if (byOrder.has(orderId) || (reservation && byProposal.has(reservation.operation.proposalId))) return false;
      const row: Row = reservation ? { ...reservation.key, fingerprint, operation: reservation.operation } : { ...key, fingerprint, denied: true };
      try {
        await transaction('readwrite', undefined, store => { store.add(row); });
      } catch (error) {
        if (error instanceof DOMException && error.name === 'ConstraintError') return false;
        throw error;
      }
      if (reservation) {
        byOrder.set(orderId, reservation);
        byProposal.set(reservation.operation.proposalId, reservation);
      }
      return true;
    },
    async denyUnsigned(key, fingerprint, operation, signal) {
      signal.throwIfAborted();
      const id = JSON.stringify(keyParts(key));
      const reservation = byOrder.get(id);
      if (!reservation || reservation.fingerprint !== fingerprint || !sameReviewedOperation(reservation.operation, operation) ||
          operation.txId !== undefined || reservation.operation.txId !== undefined) return false;
      const changed = await transaction('readwrite', false, (store, result, fail) => {
        const read = store.get(keyParts(reservation.key));
        read.onsuccess = () => {
          if (signal.aborted) return fail(signal.reason);
          const row = read.result as Row | undefined;
          if (!matchesReservation(row, reservation) || row.operation.txId !== undefined) return;
          // Keep the order ID terminal, even in a different tab. A new purchase requires a new ID.
          store.put({ ...reservation.key, fingerprint, denied: true } satisfies Row);
          result(true);
        };
      });
      if (changed) {
        byOrder.delete(id);
        byProposal.delete(reservation.operation.proposalId);
      }
      return changed;
    },
    async onOperationUpdate(handle, signal) {
      signal.throwIfAborted();
      const reservation = byProposal.get(handle.proposalId);
      if (!reservation) return; // Native wallet operations and orders won by another tab have their own checkpoints.
      const next = { ...handle };
      if (!sameReviewedOperation(next, reservation.operation) || (next.txId === undefined) !== (next.txExpiresAt === undefined)) {
        throw new UnavailableReservation(reservation.fingerprint);
      }
      await transaction('readwrite', undefined, (store, _result, fail) => {
        const read = store.get(keyParts(reservation.key));
        read.onsuccess = () => {
          const row = read.result as Row | undefined;
          if (signal.aborted) return fail(signal.reason);
          if (!matchesReservation(row, reservation)) return fail(new UnavailableReservation(reservation.fingerprint));
          if (!next.txId) return;
          if (row.operation.txId) {
            if (row.operation.txId !== next.txId || row.operation.txExpiresAt !== next.txExpiresAt) fail(new UnavailableReservation(reservation.fingerprint));
          } else store.put({ ...row, operation: next } satisfies Row);
        };
      });
      if (next.txId) reservation.operation = next;
      reservation.checkpointed = true;
      signal.throwIfAborted();
    },
  };
  sessionReservations.set(journal.onOperationUpdate, byProposal);
  return journal;
}
