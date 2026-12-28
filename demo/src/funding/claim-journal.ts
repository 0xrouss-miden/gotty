import { PilotError, type MidenSession, type OperationHandle, type ProvingMode, type Review } from '@gotty/miden';
import {
  ReviewCanceledError, ReviewExpiredError, ReviewPreflightError, SpendingSignatureRejectedError,
} from '@gotty/miden/miden/errors';
import { mergeOperationHandle, parseOperationHandle } from '@gotty/miden/operations';
import { operationKey, savedExecution } from '../operation-store.ts';
import { checkClaim, type ClaimReader } from './claim-status.ts';
import {
  archives, fundingKey, hasDeliveryForNote, readFunding, requireCurrent, savedDelivery, withFundingLock, withFundingPrompt,
  type ArchivedTransfer,
} from './transfer-journal.ts';
import { decodeDelivery, decodeTransfer, type Delivery, type SavedTransfer, type TransferSnapshot } from './transfer-record.ts';

const claimKey = (key: string, noteId: string) => key + '/claim/' + noteId;

type Reservation = { raw: string; operation: OperationHandle };
type Retry = Reservation & { execution: OperationHandle };

export function savedClaim(key: string, noteId: string, accountId: string): Reservation | undefined {
  const raw = localStorage.getItem(claimKey(key, noteId));
  return raw === null ? undefined : { raw, operation: parseOperationHandle(JSON.parse(raw), accountId) };
}

// The SDK writes the transaction separately from the review reservation.
function sameExecution(snapshot: Reservation, expected: OperationHandle) {
  const current = savedExecution(snapshot.operation);
  return current.txId === expected.txId && current.txExpiresAt === expected.txExpiresAt;
}

export function releaseClaim(key: string, noteId: string, snapshot: Reservation,
  retry?: { reviewed: TransferSnapshot; signal: AbortSignal; execution: OperationHandle }) {
  const id = claimKey(key, noteId);
  return withFundingLock(key, () => {
    if (retry) {
      retry.signal.throwIfAborted();
      requireCurrent(key, retry.reviewed);
    }
    if (localStorage.getItem(id) !== snapshot.raw || !sameExecution(snapshot, retry?.execution ?? snapshot.operation)) {
      throw new PilotError('Check the current claim again.');
    }
    // A definite pre-signing failure has no transaction to recover. Keep
    // the original operation when reopening a previous attempt.
    if (!retry && !snapshot.operation.txId) localStorage.removeItem(operationKey(snapshot.operation));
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
    const record = await decodeTransfer(item.saved, evmAddress, review.operation.accountId, review);
    if (record && matches(review, sender, record, decodeDelivery(item.delivery, record.transfer))) return item;
  }
}

const savedAttempt = () => new PilotError('This claim already has a saved attempt. Check its status in Fund account.');

// Decode providers outside the lock. The returned check is synchronous so
// it can run both before authorization and inside the storage lock.
async function prepareDepositCheck(evmAddress: string, review: Claim, signal: AbortSignal, sender?: string) {
  const { accountId } = review.operation;
  const key = fundingKey(evmAddress, accountId);
  const active = await readFunding(evmAddress, accountId, review);
  const activeMatches = () => active?.transfer && matches(review, sender, active, savedDelivery(key, active.transfer));
  const associated = activeMatches();
  const archived = associated ? [] : archives(key);
  const match = await matchingArchive(archived, evmAddress, review, sender, signal);
  signal.throwIfAborted();
  return () => {
    requireCurrent(key, active ?? null);
    if (activeMatches()) return true;
    // An archive can appear and the active slot become empty again while
    // decoding a previous snapshot. Don't approve from a stale decision.
    const current = archives(key);
    if (associated || current.length !== archived.length ||
        current.some((item, i) => item.id !== archived[i].id || item.raw !== archived[i].raw)) {
      throw new PilotError('The deposit changed. Check its status and review again.');
    }
    return !!match;
  };
}

function requireAvailable(id: string, retry?: Retry) {
  if (localStorage.getItem(id) !== (retry?.raw ?? null) || (retry && !sameExecution(retry, retry.execution))) {
    throw savedAttempt();
  }
}

// Initial sync can stop after the SDK saves the new review but before
// reserve() replaces the previous attempt. Leave that attempt intact.
function discardUnreservedReview(key: string, id: string, operation: OperationHandle, retry?: Retry) {
  return withFundingLock(key, () => {
    requireAvailable(id, retry);
    if (retry && operationKey(retry.operation) === operationKey(operation)) return;
    if (!savedExecution(operation).txId) localStorage.removeItem(operationKey(operation));
  });
}

async function prepareReservation(evmAddress: string, review: Review, signal: AbortSignal, sender?: string, retry?: Retry) {
  if (review.kind !== 'claim' || review.visibility !== 'public') return;
  signal.throwIfAborted();
  const { accountId } = review.operation;
  const key = fundingKey(evmAddress, accountId);
  const id = claimKey(key, review.noteId);
  requireAvailable(id, retry);
  // An ordinary payment can have the same amount as a deposit. Don't make
  // its approval depend on downloading an optional bridge module.
  if (!retry && sender !== undefined && sender !== review.faucetId && !hasDeliveryForNote(key, review.noteId)) return;
  // Issuer and amount justify reserving a first attempt. On a verified retry,
  // only an exact delivery can require reopening through Fund account.
  const linkedToDeposit = await prepareDepositCheck(evmAddress, review, signal, retry ? undefined : sender).catch(error => {
    signal.throwIfAborted();
    throw new PilotError('Could not check the saved deposit. Reload and check Fund account before claiming.', { cause: error });
  });
  const shouldReserve = (active: AbortSignal) => {
    active.throwIfAborted();
    requireAvailable(id, retry);
    const linked = linkedToDeposit();
    if (!linked && !retry) return false;
    // Linked deposits must reopen through the live provider check in Fund account.
    if (retry && linked) throw savedAttempt();
    if (!navigator.locks) throw new PilotError('Funding needs a secure browser with Web Locks.');
    return true;
  };

  // The SDK saves a review before the first checkpoint. Claim the prompt
  // first so two tabs cannot both save a review while waiting to reserve.
  const withPrompt = shouldReserve(signal) ? (authorize: () => Promise<void>) =>
    withFundingPrompt(key, () => {
      shouldReserve(signal);
      return authorize();
    }) : undefined;

  let reserved: Reservation | null | undefined;
  function reserve(active: AbortSignal, onWriteFailure?: (error: PilotError) => void) {
    const write = () => {
      if (!shouldReserve(active)) {
        reserved = null;
        return;
      }
      const operation = parseOperationHandle(review.operation, accountId);
      const raw = JSON.stringify(operation);
      try { localStorage.setItem(id, raw); }
      catch (cause) {
        const error = new PilotError('Unable to save the claim on this device. Check browser storage without clearing wallet data.', { cause });
        onWriteFailure?.(error);
        active.throwIfAborted();
        throw error;
      }
      // Cancellation can reach reject() before the lock promise resolves.
      // Capture the exact write while we still hold the lock.
      reserved = { raw, operation };
      return reserved;
    };
    return navigator.locks ? withFundingLock(key, write) : write();
  }
  return { withPrompt, reserve, get reserved() { return reserved; } };
}

export async function reserveClaim(evmAddress: string, review: Review, signal: AbortSignal, sender?: string) {
  const plan = await prepareReservation(evmAddress, review, signal, sender);
  return plan?.reserve(signal);
}

/** Check an earlier attempt outside the SDK's exclusive approval. A same-value
 * mint can turn out to be unrelated once the actual delivery is indexed. */
export async function claimCheckpoint(wallet: ClaimReader & Pick<MidenSession<ProvingMode>, 'id' | 'cancelReview'>,
  evmAddress: string, review: Review, signal: AbortSignal, sender?: string) {
  if (review.kind !== 'claim' || review.visibility !== 'public') return;
  signal.throwIfAborted();
  let operation = parseOperationHandle(review.operation, wallet.id);
  const key = fundingKey(evmAddress, wallet.id);
  const id = claimKey(key, review.noteId);
  const prior = savedClaim(key, review.noteId, wallet.id);
  let retry: Retry | undefined;
  if (prior) {
    const execution = savedExecution(prior.operation);
    const { status } = await checkClaim(wallet, evmAddress, execution, signal);
    signal.throwIfAborted();
    if (status !== 'reviewable') throw savedAttempt();
    retry = { ...prior, execution };
  }
  const plan = await prepareReservation(evmAddress, review, signal, sender, retry);
  let writeFailure: PilotError | undefined;
  return {
    withPrompt: plan?.withPrompt,
    async verify(next: OperationHandle, active: AbortSignal) {
      active.throwIfAborted();
      operation = mergeOperationHandle(operation, next);
      // The first checkpoint follows the durable review and account checks.
      // Recheck the same reservation through signing, proving and broadcast.
      if (plan && plan.reserved === undefined) {
        await plan.reserve(active, error => {
          // Only the SDK can tell a fresh review from a reopened approval.
          // Keep the storage guidance even when cancellation is ambiguous.
          writeFailure = error;
          wallet.cancelReview(operation.proposalId);
        });
      }
      active.throwIfAborted();
      if (localStorage.getItem(id) !== (plan?.reserved?.raw ?? null)) throw savedAttempt();
    },
    async reject(error: unknown) {
      const reserved = plan?.reserved;
      const refused = error instanceof SpendingSignatureRejectedError && error.proposalId === operation.proposalId;
      const unsigned = (error instanceof ReviewCanceledError || error instanceof ReviewPreflightError ||
        (error instanceof ReviewExpiredError && error.code === 'review_expired')) && error.unsignedProposalId === operation.proposalId;
      if (!operation.txId && (refused || unsigned)) {
        try {
          if (reserved) await releaseClaim(key, review.noteId, reserved);
          else await discardUnreservedReview(key, id, operation, retry);
        } catch { if (reserved) return savedAttempt(); }
      } else if (reserved && error instanceof ReviewExpiredError) {
        return new PilotError('The review expired. Check the original claim in Fund account.');
      } else if (reserved && error instanceof DOMException && error.name === 'AbortError') {
        return new PilotError('The wallet may have signed. Check the original claim in Fund account.');
      }
      return writeFailure;
    },
  };
}
