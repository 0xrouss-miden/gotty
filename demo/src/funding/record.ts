import type { FundingRecord, ProviderStatus } from '@gotty/bridge';
import { PilotError, type OperationHandle, type Review } from '@gotty/miden';
import { parseOperationHandle } from '@gotty/miden/operations';
import type { Hex } from 'viem';

export const fundingKey = (sender: string, accountId: string) =>
  'gotty:arc-testnet/v1/' + sender.toLowerCase() + '/' + accountId;
const claimKey = (key: string, noteId: string) => key + '/claim/' + noteId;
const deliveryKey = (key: string) => key + '/delivery';
const resumedKey = (key: string) => key + '/resumed';
export type Delivery = ProviderStatus & { step: 'delivered'; block: number; noteId: Hex };

// Keep the original Arc storage format and lock name so upgrades and older
// tabs see the same reservation. New routes use their versioned provider record.
function stored(transfer: FundingRecord) {
  const { route, sender, recipient, amount, state } = transfer;
  return route === 'circle:arc-testnet:miden-testnet:v1'
    ? { route, sender, recipient, amount, ...state as object } : transfer;
}

export function hasFunding(key: string) {
  try { return localStorage.getItem(key) !== null; }
  catch { return false; }
}

function locked<T>(key: string, action: () => T) {
  if (!navigator.locks) throw new PilotError('Funding needs a secure browser with Web Locks.');
  return navigator.locks.request(key, action);
}

// Hold this lock through the wallet reply. Another tab may keep polling but
// cannot move or replace a checkpoint before its hash is durably attached.
export function withFundingPrompt<T>(key: string, action: () => Promise<T>) {
  if (!navigator.locks) throw new PilotError('Funding needs a secure browser with Web Locks.');
  return navigator.locks.request(key + '/prompt', { ifAvailable: true }, lock => {
    if (!lock) throw new PilotError('A funding request is open in another tab. Finish it there and check again.');
    return action();
  });
}

/** Compare the whole selected transfer inside the lock. A stale tab cannot overwrite another prompt. */
export function saveFunding(key: string, next: FundingRecord | null, previous: FundingRecord | null) {
  return locked(key, () => {
    const current = localStorage.getItem(key);
    if (current !== (previous && JSON.stringify(stored(previous)))) {
      throw new PilotError('This deposit changed in another tab. Check its status before continuing.');
    }
    if (!previous || !next) localStorage.removeItem(resumedKey(key));
    if (next) localStorage.setItem(key, JSON.stringify(stored(next)));
    else {
      localStorage.removeItem(key);
      localStorage.removeItem(deliveryKey(key));
    }
  });
}

// An index for looking up an existing claim when Arc or Circle is offline.
// Always use live checks before offering a new claim.
export function savedDelivery(key: string, transfer: FundingRecord): Delivery | undefined {
  const raw = localStorage.getItem(deliveryKey(key));
  if (!raw) return;
  const saved = JSON.parse(raw) as Delivery;
  if (saved?.step === 'delivered' && JSON.stringify(saved.transfer) === JSON.stringify(stored(transfer)) &&
      /^0x[0-9a-f]{64}$/.test(saved.noteId) && Number.isSafeInteger(saved.block) && saved.block >= 0 && saved.block <= 0xffffffff) {
    return { step: 'delivered', message: 'Checking your saved claim.', transfer, noteId: saved.noteId, block: saved.block };
  }
}

export function indexDelivery(key: string, delivery: Delivery) {
  return locked(key, () => {
    if (localStorage.getItem(key) !== JSON.stringify(stored(delivery.transfer))) throw new PilotError('Check the current deposit again.');
    localStorage.setItem(deliveryKey(key), JSON.stringify({ step: delivery.step, transfer: stored(delivery.transfer), noteId: delivery.noteId, block: delivery.block }));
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
// Index public mint claims by exact note ID while a deposit is in flight.
export async function reserveClaim(evmAddress: string, review: Review, signal: AbortSignal, sender?: string) {
  if (review.kind !== 'claim' || review.visibility !== 'public') return;
  const key = fundingKey(evmAddress, review.operation.accountId);
  if (!hasFunding(key)) return;
  const { fundingProvider, fundingRoute } = await import('@gotty/bridge');
  const raw = localStorage.getItem(key);
  if (!raw) return;
  const input = JSON.parse(raw);
  const route = fundingRoute(input.route);
  if (route.provider === 'epoch' || route.faucetId !== review.faucetId) return;
  const provider = await fundingProvider(route.id);
  const active = provider.parse(input, { sender: evmAddress, recipient: review.operation.accountId });
  const state = active.state as { deposit?: unknown; action?: string } | null;
  if ((!state?.deposit && state?.action !== 'deposit') || active.output !== String(review.amount)) return;
  const id = claimKey(key, review.noteId);
  const operation = parseOperationHandle(review.operation, review.operation.accountId);
  return locked(key, () => {
    signal.throwIfAborted();
    if (localStorage.getItem(key) !== raw) throw new PilotError('The deposit changed. Check its status and review again.');
    const delivered = savedDelivery(key, active);
    if (delivered ? delivered.noteId !== review.noteId : sender !== review.faucetId) return;
    if (localStorage.getItem(id) !== null) throw new PilotError('This claim already has a saved attempt. Check its status in Fund account.');
    localStorage.setItem(id, JSON.stringify(operation));
    return () => releaseClaim(key, review.noteId, operation);
  });
}

// Archiving never cancels a transfer. Keep the original account pair and
// checkpoint so a user can return to it without replaying a wallet call.
const archivePrefix = (key: string) => key + '/archive/';
const archiveIds = (key: string) => Object.keys(localStorage).filter(id => id.startsWith(archivePrefix(key)));

function readArchive(id: string) {
  try {
    const raw = localStorage.getItem(id)!;
    const { saved, time } = JSON.parse(raw);
    const { route, amount } = JSON.parse(saved);
    if (typeof route === 'string' && typeof amount === 'string' && typeof time === 'number') {
      return { id, raw, time, route, amount };
    }
  } catch { /* Leave damaged entries intact, without hiding other deposits. */ }
}

export function archives(key: string) {
  try {
    return archiveIds(key).sort().reverse().map(readArchive).filter(item => item !== undefined);
  } catch { return []; }
}

// Arc's event has no attempt ID. Once two attempts might overlap, only the
// saved hash or a user-supplied hash can disambiguate their matching events.
export function canDiscoverArc(key: string, transfer: FundingRecord) {
  return !localStorage.getItem(resumedKey(key)) && archiveIds(key).every(id => {
    const item = readArchive(id);
    return item && (item.route !== transfer.route || item.amount !== transfer.amount);
  });
}

export function archiveFunding(key: string, transfer: FundingRecord, signal: AbortSignal) {
  return withFundingPrompt(key, () => locked(key, () => {
    signal.throwIfAborted();
    const saved = localStorage.getItem(key);
    if (saved !== JSON.stringify(stored(transfer))) throw new PilotError('This deposit changed. Check its status again.');
    const time = Date.now();
    const snapshot = { saved, time, delivery: localStorage.getItem(deliveryKey(key)) };
    localStorage.setItem(archivePrefix(key) + time + '/' + crypto.randomUUID(), JSON.stringify(snapshot));
    localStorage.removeItem(key);
    localStorage.removeItem(deliveryKey(key));
    localStorage.removeItem(resumedKey(key));
  }));
}

export async function restoreFunding(sender: string, recipient: string, archive: ReturnType<typeof archives>[number], signal: AbortSignal) {
  const key = fundingKey(sender, recipient);
  if (!archive.id.startsWith(archivePrefix(key))) throw new PilotError('Choose this account’s archived deposit.');
  const { saved, delivery } = JSON.parse(archive.raw);
  const input = JSON.parse(saved);
  const { fundingProvider } = await import('@gotty/bridge');
  const transfer = (await fundingProvider(input.route)).parse(input, { sender, recipient });
  if (saved !== JSON.stringify(stored(transfer))) throw new PilotError('Unable to verify the archived deposit.');
  return locked(key, () => {
    signal.throwIfAborted();
    if (localStorage.getItem(key) !== null || localStorage.getItem(archive.id) !== archive.raw) {
      throw new PilotError('This deposit changed in another tab. Check its status again.');
    }
    // A write failure must leave the archive intact.
    if (input.deposit) localStorage.setItem(resumedKey(key), '1');
    else localStorage.removeItem(resumedKey(key));
    if (typeof delivery === 'string') localStorage.setItem(deliveryKey(key), delivery);
    else localStorage.removeItem(deliveryKey(key));
    localStorage.setItem(key, saved);
    localStorage.removeItem(archive.id);
  });
}
