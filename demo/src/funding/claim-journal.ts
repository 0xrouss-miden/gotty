import { PilotError, type OperationHandle, type Review } from '@gotty/miden';
import { parseOperationHandle } from '@gotty/miden/operations';
import { archives, fundingKey, readFunding, requireCurrent, savedDelivery, withFundingLock, type ArchivedTransfer } from './transfer-journal.ts';
import { decodeDelivery, decodeTransfer, type Delivery, type SavedTransfer, type TransferSnapshot } from './transfer-record.ts';

const claimKey = (key: string, noteId: string) => key + '/claim/' + noteId;

type Reservation = { raw: string; operation: OperationHandle };

export function savedClaim(key: string, noteId: string, accountId: string): Reservation | undefined {
  const raw = localStorage.getItem(claimKey(key, noteId));
  return raw === null ? undefined : { raw, operation: parseOperationHandle(JSON.parse(raw), accountId) };
}

export function releaseClaim(key: string, noteId: string, reservation: Reservation,
  retry?: { reviewed: TransferSnapshot; signal: AbortSignal }) {
  const id = claimKey(key, noteId);
  return withFundingLock(key, () => {
    if (retry) {
      retry.signal.throwIfAborted();
      requireCurrent(key, retry.reviewed);
    }
    if (localStorage.getItem(id) !== reservation.raw) throw new PilotError('Check the current claim again.');
    localStorage.removeItem(id);
  });
}

type Claim = Extract<Review, { kind: 'claim' }>;

// The dashboard can discover a mint before the bridge can attest to it.
// Once we know the delivery, only its exact note can belong to this deposit.
function matches(review: Claim, sender: string | undefined, { route, transfer, evidence }: SavedTransfer, delivery?: Delivery) {
  return route.provider !== 'epoch' && route.faucetId === review.faucetId &&
    evidence.depositAttempted && transfer.output === String(review.amount) &&
    (delivery ? delivery.noteId === review.noteId : sender === review.faucetId);
}

// Only load provider modules for plausible mints. None of these reads may
// hold up a different tab saving its wallet reply under the account lock.
async function matchingArchive(items: ArchivedTransfer[], evmAddress: string, review: Claim,
  sender: string | undefined, signal: AbortSignal) {
  for (const item of items) {
    signal.throwIfAborted();
    if (item.output !== String(review.amount)) continue;
    const record = await decodeTransfer(item.saved, evmAddress, review.operation.accountId);
    if (record && matches(review, sender, record, decodeDelivery(item.delivery, record.transfer))) return item;
  }
}

export async function reserveClaim(evmAddress: string, review: Review, signal: AbortSignal, sender?: string) {
  if (review.kind !== 'claim' || review.visibility !== 'public') return;
  const { accountId } = review.operation;
  const key = fundingKey(evmAddress, accountId);
  const id = claimKey(key, review.noteId);
  const checkAvailable = () => {
    signal.throwIfAborted();
    if (localStorage.getItem(id) !== null) {
      throw new PilotError('This claim already has a saved attempt. Check its status in Fund account.');
    }
  };
  checkAvailable();
  const active = await readFunding(evmAddress, accountId);
  const activeMatches = () => active?.transfer && matches(review, sender, active, savedDelivery(key, active.transfer));
  const associated = activeMatches();
  const archived = associated ? [] : archives(key);
  const match = await matchingArchive(archived, evmAddress, review, sender, signal);

  const reserve = () => {
    checkAvailable();
    requireCurrent(key, active ?? null);
    if (!activeMatches()) {
      // An archive can appear and the active slot become empty again while
      // decoding a previous snapshot. Don't approve from a stale decision.
      const current = archives(key);
      if (associated || current.length !== archived.length ||
          current.some((item, i) => item.id !== archived[i].id || item.raw !== archived[i].raw)) {
        throw new PilotError('The deposit changed. Check its status and review again.');
      }
      if (!match) return;
    }
    if (!navigator.locks) throw new PilotError('Funding needs a secure browser with Web Locks.');
    const operation = parseOperationHandle(review.operation, accountId);
    const raw = JSON.stringify(operation);
    localStorage.setItem(id, raw);
    return () => releaseClaim(key, review.noteId, { raw, operation });
  };

  // A dashboard without funding must still work in browsers without Web Locks.
  return navigator.locks ? withFundingLock(key, reserve) : reserve();
}
