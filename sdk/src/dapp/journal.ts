import { matchesScope, type NetworkScope } from '../miden/deployment.ts';
import { matchesDeployment } from '../miden/operation-recovery/deployment.ts';
import { sameReviewedOperation } from '../miden/operation-recovery/handle.ts';
import type { OperationHandle, OperationUpdate } from '../miden/operation-recovery/types.ts';

export type PaymentRequestKey = NetworkScope & Readonly<{ origin: string; accountId: string; requestId: string }>;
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
type ReservedPayment = { fingerprint: string; operation: OperationHandle };
type Reservation = ReservedPayment & { key: PaymentRequestKey; checkpointed?: boolean };
type KnownDecision = ReservedPayment | { fingerprint: string; denied: true };
// The initial reservation already contains the proposal. Reading it back by itself
// cannot tell us whether connectMiden actually called this journal before signing.
const sessionReservations = new WeakMap<OperationUpdate, Map<string, Reservation>>();

function proposalKey(handle: OperationHandle) {
  return JSON.stringify([handle.network, handle.genesisCommitment, handle.proposalId]);
}

export function checkJournalConnection(journal: PaymentJournal, handle: OperationHandle) {
  const reservations = sessionReservations.get(journal.onOperationUpdate);
  if (reservations && !reservations.get(proposalKey(handle))?.checkpointed) {
    throw new Error('Pass the same payment journal to connectMiden.onOperationUpdate and attachPaymentFrame.');
  }
}
const storeName = 'payments';
const keyParts = (key: PaymentRequestKey) => [key.origin, key.network, key.accountId, key.requestId];
const completeCheckpoint = ({ txId, txExpiresAt }: OperationHandle) => (txId === undefined) === (txExpiresAt === undefined);

function matchesReservation(row: Row | undefined, reservation: ReservedPayment): row is Row & { operation: OperationHandle } {
  const { operation, fingerprint } = reservation;
  return !!row?.operation && !row.denied && row.fingerprint === fingerprint && sameReviewedOperation(row.operation, operation) &&
    completeCheckpoint(row.operation) &&
    (operation.txId === undefined || (operation.txId === row.operation.txId && operation.txExpiresAt === row.operation.txExpiresAt));
}

/** A known order's row was lost. Its fingerprint stays at the wallet origin. */
export class UnavailableReservation extends Error {
  readonly fingerprint: string;
  constructor(fingerprint: string) {
    super('The saved checkout reservation is missing or has changed.');
    this.fingerprint = fingerprint;
  }
}
function openJournal(key: PaymentRequestKey): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (!matchesScope(key)) throw new Error('Invalid payment network.');
    const name = key.network === 'testnet' ? 'gotty-dapp-payments-v1' : 'gotty-dapp-payments-v2:' + key.genesisCommitment;
    const request = indexedDB.open(name, 1);
    request.onupgradeneeded = () => {
      const store = request.result.createObjectStore(storeName, { keyPath: ['origin', 'network', 'accountId', 'requestId'] });
      store.createIndex('proposal', ['network', 'accountId', 'operation.guardianCommitment', 'operation.proposalId'], { unique: true });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function transaction<T>(key: PaymentRequestKey, mode: IDBTransactionMode, initial: T,
  run: (store: IDBObjectStore, result: (value: T) => void, fail: (reason: unknown) => void) => void): Promise<T> {
  const db = await openJournal(key);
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
  // Readers remember the strongest decision they saw. Only the winning tab owns the proposal callbacks.
  const byOrder = new Map<string, KnownDecision>();
  const byProposal = new Map<string, Reservation>();
  function keepsDecision(row: Row | undefined, previous: KnownDecision) {
    if (!row?.denied) return 'operation' in previous && matchesReservation(row, previous);
    if (row.operation || row.fingerprint !== previous.fingerprint) return false;
    // The owner can close an unsigned reservation while another tab is watching.
    return 'denied' in previous || (previous.operation.txId === undefined && byProposal.get(proposalKey(previous.operation)) !== previous);
  }

  const journal: PaymentJournal = {
    get(input) {
      const key = { ...input };
      const parts = keyParts(key);
      const id = JSON.stringify(parts);
      return transaction<SavedPayment | undefined>(key, 'readonly', undefined, (store, result, fail) => {
        const request = store.get(parts);
        request.onsuccess = () => {
          const row = request.result as Row | undefined;
          const previous = byOrder.get(id);
          if (previous && !keepsDecision(row, previous)) return fail(new UnavailableReservation(previous.fingerprint));
          if (!row) return;
          const { fingerprint, operation, denied } = row;
          if (!matchesScope(row) || row.network !== key.network || (operation && (!matchesDeployment(operation, key.network) ||
              operation.accountId !== key.accountId))) return fail(new UnavailableReservation(fingerprint));
          if (denied) byOrder.set(id, { fingerprint, denied });
          else if (operation) {
            if (previous && 'operation' in previous) previous.operation = { ...operation };
            else byOrder.set(id, { fingerprint, operation: { ...operation } });
          }
          result({ fingerprint, operation, denied });
        };
      });
    },
    async decide(input, fingerprint, decision) {
      const key = { ...input };
      if (!matchesScope(key)) throw new Error('Invalid payment network.');
      const orderId = JSON.stringify(keyParts(key));
      const reservation = 'operation' in decision ? { key: { ...key }, fingerprint, operation: { ...decision.operation } } : undefined;
      if (reservation && (key.accountId !== reservation.operation.accountId || !matchesDeployment(reservation.operation, key.network))) {
        throw new Error('The payment belongs to a different account.');
      }
      if (reservation && !completeCheckpoint(reservation.operation)) throw new Error('Save the transaction ID and expiry together.');
      const taken = () => byOrder.has(orderId) || (reservation && byProposal.has(proposalKey(reservation.operation)));
      if (taken()) return false;
      const row: Row = reservation ? { ...reservation.key, fingerprint, operation: reservation.operation } : { ...key, fingerprint, denied: true };
      try {
        const added = await transaction(key, 'readwrite', false, (store, result) => {
          // A pending read can observe the old decision while the database is being reopened.
          if (taken()) return;
          store.add(row);
          result(true);
        });
        if (!added) return false;
      } catch (error) {
        if (error instanceof DOMException && error.name === 'ConstraintError') return false;
        throw error;
      }
      byOrder.set(orderId, reservation ?? { fingerprint, denied: true });
      if (reservation) byProposal.set(proposalKey(reservation.operation), reservation);
      return true;
    },
    async denyUnsigned(key, fingerprint, operation, signal) {
      signal.throwIfAborted();
      if (!matchesScope(key)) return false;
      const id = JSON.stringify(keyParts(key));
      const reservation = byProposal.get(proposalKey(operation));
      if (!reservation || byOrder.get(id) !== reservation ||
          reservation.fingerprint !== fingerprint || !sameReviewedOperation(reservation.operation, operation) ||
          operation.txId !== undefined || operation.txExpiresAt !== undefined || reservation.operation.txId !== undefined) return false;
      const changed = await transaction(reservation.key, 'readwrite', false, (store, result, fail) => {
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
        byOrder.set(id, { fingerprint, denied: true });
        byProposal.delete(proposalKey(reservation.operation));
      }
      return changed;
    },
    async onOperationUpdate(handle, signal) {
      signal.throwIfAborted();
      const reservation = byProposal.get(proposalKey(handle));
      if (!reservation) return; // Native wallet operations and orders won by another tab have their own checkpoints.
      const next = { ...handle };
      if (!sameReviewedOperation(next, reservation.operation) || !completeCheckpoint(next)) {
        throw new UnavailableReservation(reservation.fingerprint);
      }
      await transaction(reservation.key, 'readwrite', undefined, (store, _result, fail) => {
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
