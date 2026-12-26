import type { ArcStatus, ArcTransfer } from '@gotty/bridge';
import { PilotError, type OperationHandle, type Review } from '@gotty/miden';
import { parseOperationHandle } from '@gotty/miden/operations';
import { isUsdcx } from '../assets.ts';

export const fundingKey = (sender: string, accountId: string) =>
  'gotty:arc-testnet/v1/' + sender.toLowerCase() + '/' + accountId;
const claimKey = (key: string, noteId: string) => key + '/claim/' + noteId;
const deliveryKey = (key: string) => key + '/delivery';
type Delivery = Extract<ArcStatus, { step: 'delivered' }>;

export function hasFunding(key: string) {
  try { return localStorage.getItem(key) !== null; }
  catch { return false; }
}

function locked<T>(key: string, action: () => T) {
  if (!navigator.locks) throw new PilotError('Funding needs a secure browser with Web Locks.');
  return navigator.locks.request(key, action);
}

/** Compare the whole selected transfer inside the lock. A stale tab cannot overwrite another prompt. */
export function saveFunding(key: string, next: ArcTransfer | null, previous: ArcTransfer | null) {
  return locked(key, () => {
    const current = localStorage.getItem(key);
    if (current !== (previous && JSON.stringify(previous))) {
      throw new PilotError('This deposit changed in another tab. Check its status before continuing.');
    }
    if (next) localStorage.setItem(key, JSON.stringify(next));
    else {
      localStorage.removeItem(key);
      localStorage.removeItem(deliveryKey(key));
    }
  });
}

// An index for looking up an existing claim when Arc or Circle is offline.
// Always use live checks before offering a new claim.
export function savedDelivery(key: string, transfer: ArcTransfer): Delivery | undefined {
  const raw = localStorage.getItem(deliveryKey(key));
  if (!raw || !transfer.deposit?.hash) return;
  const saved = JSON.parse(raw) as Delivery;
  if (saved?.step === 'delivered' && JSON.stringify(saved.transfer) === JSON.stringify(transfer) &&
      /^0x[0-9a-f]{64}$/.test(saved.noteId) && Number.isSafeInteger(saved.block) && saved.block >= 0 && saved.block <= 0xffffffff) {
    return { step: 'delivered', transfer, noteId: saved.noteId, block: saved.block };
  }
}

export function indexDelivery(key: string, delivery: Delivery) {
  return locked(key, () => {
    if (localStorage.getItem(key) !== JSON.stringify(delivery.transfer)) throw new PilotError('Check the current deposit again.');
    localStorage.setItem(deliveryKey(key), JSON.stringify(delivery));
  });
}

export function savedClaim(key: string, noteId: string, accountId: string) {
  const raw = localStorage.getItem(claimKey(key, noteId));
  return raw === null ? undefined : parseOperationHandle(JSON.parse(raw), accountId);
}

export function releaseClaim(key: string, noteId: string, operation: OperationHandle) {
  const id = claimKey(key, noteId);
  return locked(key, () => {
    if (localStorage.getItem(id) !== JSON.stringify(operation)) throw new PilotError('Check the current claim again.');
    localStorage.removeItem(id);
  });
}

// The dashboard may discover a note before Circle returns its attestation.
// Index public USDCx claims by exact note ID while a deposit is in flight.
export async function reserveClaim(key: string, review: Review, signal: AbortSignal, sender?: string) {
  if (review.kind !== 'claim' || review.visibility !== 'public' || !isUsdcx(review.faucetId) || !hasFunding(key)) return;
  const id = claimKey(key, review.noteId);
  const operation = parseOperationHandle(review.operation, review.operation.accountId);
  return locked(key, () => {
    signal.throwIfAborted();
    const active: ArcTransfer | null = JSON.parse(localStorage.getItem(key) ?? 'null');
    if (!active?.deposit || active.amount !== String(review.amount)) return;
    const delivered = savedDelivery(key, active);
    if (delivered ? delivered.noteId !== review.noteId : sender !== review.faucetId) return;
    if (localStorage.getItem(id) !== null) throw new PilotError('This claim already has a saved attempt. Check its status in Fund account.');
    localStorage.setItem(id, JSON.stringify(operation));
    return () => releaseClaim(key, review.noteId, operation);
  });
}
