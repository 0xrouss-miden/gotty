import { Account, StoragePatchOperation, type AccountDelta, type AccountStorage, type AccountStoragePatch, type TransactionSummary } from '@miden-sdk/miden-sdk';
import { PilotError } from '../errors.ts';

type Own = <T extends { free(): void }>(handle: T) => T;

function matchesInitialStorage(initial: AccountStorage, patch: AccountStoragePatch, own: Own): boolean {
  const remaining = new Set(initial.getSlotNames());
  for (const slot of patch.valueSlots().map(own)) {
    if (slot.operation !== StoragePatchOperation.Create || !remaining.delete(slot.slotName)) return false;
    // getItem also returns a map root. A value slot must have the original slot type.
    if (initial.getMapEntries(slot.slotName)?.map(own) !== undefined) return false;
    const value = slot.value;
    if (!value) return false;
    const proposed = own(value).toHex();
    const expected = initial.getItem(slot.slotName);
    if (!expected || own(expected).toHex() !== proposed) return false;
  }
  for (const slot of patch.mapSlots().map(own)) {
    if (slot.operation !== StoragePatchOperation.Create || !remaining.delete(slot.slotName)) return false;
    const original = initial.getMapEntries(slot.slotName)?.map(own);
    if (!original) return false;
    const entries = new Map(original.map(entry => [entry.key, entry.value]));
    for (const entry of slot.entries().map(own)) {
      const key = own(entry.key).toHex();
      if (entries.get(key) !== own(entry.value).toHex()) return false;
      entries.delete(key);
    }
    if (entries.size) return false;
  }
  return remaining.size === 0;
}

// The 0.19.0 bindings expose the delta's storage and vault but omit its optional code.
// Protocol 0.19.0 serializes AccountDelta as ID | storage | vault | optional code | nonce.
export function matchesCode(delta: AccountDelta, storageBytes: number, vaultBytes: number, initial: Account | undefined, own: Own): boolean {
  const bytes = delta.serialize();
  const idBytes = 15;
  const nonceBytes = 8;
  const option = idBytes + storageBytes + vaultBytes;
  const end = bytes.length - nonceBytes;
  if (!initial) return bytes[option] === 0 && option + 1 === end;
  if (bytes[option] !== 1 || option + 1 >= end) return false;

  // Decode the complete proposed code with Miden's Account parser. Its minimal v1 frame
  // is version | ID | empty vault (vuint 0) | zero slots | code | nonce 1 | absent seed.
  const code = bytes.subarray(option + 1, end);
  const prefix = 1 + idBytes + 2;
  const frame = new Uint8Array(prefix + code.length + nonceBytes + 1);
  frame[0] = 1;
  frame.set(bytes.subarray(0, idBytes), 1);
  frame[1 + idBytes] = 1;
  frame.set(code, prefix);
  frame[prefix + code.length] = 1;
  const decoded = own(Account.deserialize(frame));
  const encoded = decoded.serialize();
  return encoded.length === frame.length && encoded.every((value, index) => value === frame[index]) &&
    own(own(decoded.code()).commitment()).toHex() === own(own(initial.code()).commitment()).toHex();
}

/** A payment preserves the account's policy, including when its first claim deploys it. */
export function verifyPaymentAccount(summary: TransactionSummary, account: Account, kind: 'send' | 'claim' | 'swap-fill'): void;
export function verifyPaymentAccount(summary: TransactionSummary, accountId: string, kind: 'send'): void;
export function verifyPaymentAccount(summary: TransactionSummary, account: Account | string, kind: 'send' | 'claim' | 'swap-fill'): void {
  const handles: { free(): void }[] = [];
  const own: Own = handle => { handles.push(handle); return handle; };
  const mismatch = () => { throw new PilotError('The proposed account state differs from the account being reviewed.'); };
  try {
    const delta = own(summary.accountDelta());
    const accountId = typeof account === 'string' ? account : own(account.id()).toString();
    if (own(delta.id()).toString() !== accountId || own(delta.nonceDelta()).asInt() !== 1n) mismatch();
    const initial = typeof account !== 'string' && account.isNew() ? account : undefined;
    const storage = own(delta.storage());
    if (initial) {
      if (kind !== 'claim' || own(initial.nonce()).asInt() !== 0n || own(initial.vault()).assets().map(own).length ||
          !matchesInitialStorage(own(initial.storage()), storage, own)) mismatch();
    } else if (!storage.isEmpty()) mismatch();
    if (!matchesCode(delta, storage.serialize().length, own(delta.vault()).serialize().length, initial, own)) mismatch();
  } finally {
    for (const handle of handles.reverse()) handle.free?.();
  }
}
