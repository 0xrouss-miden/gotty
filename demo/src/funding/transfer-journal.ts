import type { FundingAction, FundingProvider, FundingRecord, FundingSubmission } from '@gotty/bridge';
import { PilotError } from '@gotty/miden';
import {
  decodeDelivery, decodeTransfer, sameTransfer, stored,
  type Delivery, type ExpectedMint, type TransferSnapshot, type UnreadableTransfer,
} from './transfer-record.ts';

// Keep the original Arc storage key and lock name across upgrades.
export const fundingKey = (sender: string, accountId: string) =>
  'gotty:arc-testnet/v1/' + sender.toLowerCase() + '/' + accountId;
const deliveryKey = (key: string) => key + '/delivery';
const resumedKey = (key: string) => key + '/resumed';

export function fundingStorageWarning(reason: unknown) {
  if (reason instanceof DOMException && reason.name === 'QuotaExceededError') {
    return 'Browser storage is full. Free space without clearing your wallet data.';
  }
}

export async function readFunding(sender: string, recipient: string, mint?: ExpectedMint) {
  const raw = localStorage.getItem(fundingKey(sender, recipient));
  if (raw === null) return;
  return await decodeTransfer(raw, sender, recipient, mint) ?? { raw, transfer: undefined };
}

export function hasFunding(key: string) {
  try { return localStorage.getItem(key) !== null; }
  catch { return false; }
}

export function withFundingLock<T>(key: string, action: () => T) {
  if (!navigator.locks) throw new PilotError('Funding needs a secure browser with Web Locks.');
  return navigator.locks.request(key, action);
}

// Hold this lock through the wallet reply. Another tab may keep polling but
// cannot move the deposit while a hash or claim reservation is being saved.
export async function withFundingPrompt<T>(key: string, action: () => Promise<T>): Promise<T> {
  if (!navigator.locks) throw new PilotError('Funding needs a secure browser with Web Locks.');
  return await navigator.locks.request(key + '/prompt', { ifAvailable: true }, lock => {
    if (!lock) throw new PilotError('A funding request is open in another tab. Finish it there and check again.');
    return action();
  });
}

export function requireCurrent(key: string, expected: TransferSnapshot | UnreadableTransfer | null) {
  if (localStorage.getItem(key) !== (expected?.raw ?? null)) {
    throw new PilotError('This deposit changed in another tab. Check its status before continuing.');
  }
}

// Outside a prompt, always acquire locks in the same order. Only the
// synchronous storage update needs to hold the journal lock.
function updateFunding<T>(key: string, action: () => T) {
  return withFundingPrompt(key, () => withFundingLock(key, action));
}

function writeTransfer(key: string, next: FundingRecord, previous: TransferSnapshot | null) {
  requireCurrent(key, previous);
  const raw = JSON.stringify(stored(next));
  if (!previous) localStorage.removeItem(resumedKey(key));
  localStorage.setItem(key, raw);
  return { raw, transfer: next };
}

export function saveFunding(key: string, next: FundingRecord, previous: TransferSnapshot | null, signal: AbortSignal) {
  return updateFunding(key, () => {
    signal.throwIfAborted();
    return writeTransfer(key, next, previous);
  });
}

function clearActive(key: string) {
  localStorage.removeItem(key);
  localStorage.removeItem(deliveryKey(key));
  localStorage.removeItem(resumedKey(key));
}

export function finishFunding(key: string, previous: TransferSnapshot, signal: AbortSignal) {
  return updateFunding(key, () => {
    signal.throwIfAborted();
    requireCurrent(key, previous);
    clearActive(key);
  });
}

// A single prompt may reserve the attempt, save a hash or roll back a
// definite rejection. Each write must follow the last successful one.
export function submitFunding(key: string, reviewed: TransferSnapshot, provider: FundingProvider,
  action: FundingAction, options: Omit<FundingSubmission, 'save'>, onSettled?: (saved: TransferSnapshot) => void) {
  let current = reviewed;
  return withFundingPrompt(key, async () => {
    requireCurrent(key, reviewed);
    await provider.submit(reviewed.transfer, action, {
      ...options,
      async save(next, previous) {
        const expected = current;
        if (!sameTransfer(expected.transfer, previous)) throw new PilotError('Check the current deposit again.');
        // A late hash or rollback still belongs to the original wallet after logout.
        current = await withFundingLock(key, () => writeTransfer(key, next, expected));
      },
    });
    return current;
  }).finally(() => {
    // A lost reply can still leave an attempt or a signed hash on disk.
    if (current !== reviewed) onSettled?.(current);
  });
}

export function savedDelivery(key: string, transfer: FundingRecord) {
  return decodeDelivery(localStorage.getItem(deliveryKey(key)), transfer);
}

export function indexDelivery(key: string, delivery: Delivery & TransferSnapshot, signal: AbortSignal) {
  return updateFunding(key, () => {
    signal.throwIfAborted();
    requireCurrent(key, delivery);
    const { step, transfer, noteId, block } = delivery;
    localStorage.setItem(deliveryKey(key), JSON.stringify({ step, transfer: stored(transfer), noteId, block }));
  });
}

// Archiving never cancels a transfer. Keep the original account pair and
// checkpoint so a user can return to it without replaying a wallet call.
const archivePrefix = (key: string) => key + '/archive/';
const archiveIds = (key: string) => Object.keys(localStorage).filter(id => id.startsWith(archivePrefix(key)));

function readArchive(id: string) {
  try {
    const raw = localStorage.getItem(id);
    if (raw === null) return;
    const { saved, time, unreadable, delivery } = JSON.parse(raw);
    if (typeof saved !== 'string') return;
    const { route, amount, output = amount } = JSON.parse(saved);
    if (typeof route === 'string' && typeof amount === 'string' && typeof output === 'string' &&
        typeof time === 'number' && Number.isSafeInteger(time) && time >= 0 && time <= 8_640_000_000_000_000) {
      return { id, raw, time, route, amount, output, saved, unreadable: Boolean(unreadable),
        delivery: typeof delivery === 'string' ? delivery : null };
    }
  } catch { /* Leave damaged entries intact, without hiding other deposits. */ }
}

export type ArchivedTransfer = NonNullable<ReturnType<typeof readArchive>>;

export function archives(key: string): ArchivedTransfer[] {
  try {
    return archiveIds(key).sort().reverse().map(readArchive).filter(item => item !== undefined);
  } catch { return []; }
}

// An index is only a hint to load the provider. A matching record still
// needs the ordinary owner, transfer and delivery checks.
export function hasDeliveryForNote(key: string, noteId: string) {
  function matches(raw: string | null) {
    try { return raw !== null && JSON.parse(raw)?.noteId === noteId; }
    catch { return false; }
  }
  return matches(localStorage.getItem(deliveryKey(key))) || archives(key).some(item => matches(item.delivery));
}

// A previous version may have marked a valid transfer unreadable. Check the
// original bytes against today's provider and both owners before offering it.
export async function resumableArchives(sender: string, recipient: string) {
  const entries = archives(fundingKey(sender, recipient));
  const checks = await Promise.allSettled(entries.map(item => decodeTransfer(item.saved, sender, recipient)));
  return {
    items: entries.filter((_, i) => {
      const check = checks[i];
      return check.status === 'fulfilled' && check.value !== undefined;
    }),
    unavailable: checks.some(check => check.status === 'rejected'),
  };
}

// Arc's event has no attempt ID. Once two attempts might overlap, only the
// saved hash or a user-supplied hash can disambiguate their matching events.
export function canDiscoverArc(key: string, transfer: FundingRecord) {
  return !localStorage.getItem(resumedKey(key)) && archiveIds(key).every(id => {
    const item = readArchive(id);
    return item && !item.unreadable && (item.route !== transfer.route || item.amount !== transfer.amount);
  });
}

export function archiveFunding(key: string, record: TransferSnapshot | UnreadableTransfer, signal: AbortSignal) {
  return updateFunding(key, () => {
    signal.throwIfAborted();
    requireCurrent(key, record);
    const time = Date.now();
    const snapshot = { saved: record.raw, time, ...(!record.transfer && { unreadable: true }), delivery: localStorage.getItem(deliveryKey(key)) };
    localStorage.setItem(archivePrefix(key) + time + '/' + crypto.randomUUID(), JSON.stringify(snapshot));
    clearActive(key);
  });
}

export async function restoreFunding(sender: string, recipient: string, archive: ArchivedTransfer, signal: AbortSignal) {
  const key = fundingKey(sender, recipient);
  if (!archive.id.startsWith(archivePrefix(key))) throw new PilotError('Choose this account’s archived deposit.');
  const { saved, delivery } = JSON.parse(archive.raw);
  const record = await decodeTransfer(saved, sender, recipient);
  if (!record) throw new PilotError('Unable to verify the archived deposit.');
  return updateFunding(key, () => {
    signal.throwIfAborted();
    if (localStorage.getItem(key) !== null || localStorage.getItem(archive.id) !== archive.raw) {
      throw new PilotError('This deposit changed in another tab. Check its status again.');
    }
    // A write failure must leave the archive intact.
    if (record.evidence.depositAttempted) localStorage.setItem(resumedKey(key), '1');
    else localStorage.removeItem(resumedKey(key));
    if (typeof delivery === 'string') localStorage.setItem(deliveryKey(key), delivery);
    else localStorage.removeItem(deliveryKey(key));
    localStorage.setItem(key, saved);
    localStorage.removeItem(archive.id);
  });
}
