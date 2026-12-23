import type { SessionKeyStore, StoredSessionKey } from '@openzeppelin/miden-multisig-client';
import type { ReconnectOptions } from './types.ts';
import type { SearchedNotes } from '../miden/account/note-search.ts';
import type { MidenNetwork } from '../miden/network.ts';
import { PilotError } from '../miden/errors.ts';

/** The note search checks its own record. */
export type Hint = { publicKey: string; accountId: string; notes?: Partial<SearchedNotes> | null };
export type Reconnection = {
  hint?: Hint;
  remember(hint: Hint): void;
  forget(reason?: 'multiple'): void;
  store?: SessionKeyStore;
};

async function digest(fields: string[]) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(fields)));
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
}

function read(storage: Storage, key: string) {
  try { return storage.getItem(key); } catch { return null; }
}

function clear(storage: Storage, key: string, value: string) {
  try { if (read(storage, key) === value) storage.removeItem(key); } catch { /* Storage is optional. */ }
}

function parseHint(raw: string | null, generation: string | null): Hint | undefined {
  if (!raw) return;
  try {
    const value = JSON.parse(raw);
    if ((value?.generation ?? null) !== generation) return;
    if (typeof value?.publicKey === 'string' && /^0x0[23][a-f0-9]{64}$/i.test(value.publicKey) &&
        typeof value.accountId === 'string' && /^0x[a-f0-9]{30}$/.test(value.accountId)) {
      return { publicKey: value.publicKey, accountId: value.accountId, notes: value.notes };
    }
  } catch { /* Discover normally on malformed local data. */ }
}

/** Only a matching host login in this tab can resume the last grant. Never serialize a signing key. */
export function grantStore(db: SessionKeyStore, tab: Storage, profile: string, login: string, signal: AbortSignal): SessionKeyStore {
  const key = (id: string) => profile + ':' + id;
  const marker = (id: string, publicKey: string) => JSON.stringify([login, id, publicKey]);
  function track(id: string, publicKey: string) {
    const remove = () => {
      clear(tab, profile, marker(id, publicKey));
      void db.remove(key(id), publicKey).catch(() => undefined);
    };
    if (signal.aborted) remove();
    else signal.addEventListener('abort', remove, { once: true });
  }
  return {
    async load(id) {
      if (signal.aborted || !read(tab, profile)) return null;
      const record = await db.load(key(id)).catch(() => null);
      if (!record || record.id !== key(id) || signal.aborted ||
          read(tab, profile) !== marker(id, record.publicKey)) return null;
      track(id, record.publicKey);
      if (!Number.isSafeInteger(record.expiresAt) || record.privateKey?.type !== 'private' ||
          record.privateKey.extractable !== false || record.privateKey.algorithm?.name !== 'ECDSA' ||
          (record.privateKey.algorithm as EcKeyAlgorithm).namedCurve !== 'P-256') {
        await this.remove(id, record.publicKey);
        return null;
      }
      return { ...record, id };
    },
    async save(record: StoredSessionKey) {
      if (signal.aborted) return;
      const { id, publicKey } = record;
      try {
        await db.save({ ...record, id: key(id) });
        if (!signal.aborted) tab.setItem(profile, marker(id, publicKey));
        track(id, publicKey);
      } catch {
        // Keep the new session usable in memory if IndexedDB or sessionStorage is blocked.
        await this.remove(id, publicKey);
      }
    },
    async remove(id, publicKey) {
      clear(tab, profile, marker(id, publicKey));
      await db.remove(key(id), publicKey).catch(() => undefined);
    },
  };
}

export async function browserReconnection(options: ReconnectOptions, network: MidenNetwork, address: string,
  signal: AbortSignal): Promise<Reconnection | undefined> {
  const { profile, session } = options;
  if (typeof profile !== 'string' || !profile.trim() ||
      (session !== undefined && (typeof session !== 'string' || !session.trim()))) {
    throw new PilotError('Supply a stable profile and, for reloads, a distinct host login ID.');
  }
  if (typeof window === 'undefined' || !globalThis.crypto?.subtle) return;
  const name = 'gotty:reconnect:1:' + await digest([profile, address.toLowerCase(), network.guardianUrl,
    network.rpcUrl, network.tokenId, network.proverUrl, network.noteTransportUrl ?? '']);
  let local: Storage;
  try { local = window.localStorage; } catch { return; }
  // Keep the generation separate so a stale writer cannot overwrite an invalidation
  // between its last check and setItem. Legacy hints belong to the initial generation.
  const generationKey = name + ':generation';
  let raw = read(local, name);
  const generation = read(local, generationKey);
  const hint = parseHint(raw, generation);
  let store: SessionKeyStore | undefined;
  if (session && !signal.aborted) {
    try {
      const tab = window.sessionStorage;
      const { IndexedDbSessionKeyStore } = await import('@openzeppelin/miden-multisig-client');
      store = grantStore(new IndexedDbSessionKeyStore('gotty-guardian-grants'), tab, name, await digest([name, session]), signal);
    } catch { /* Without tab storage, reconnect with a fresh grant. */ }
  }
  return {
    hint, store,
    remember({ publicKey, accountId, notes }) {
      // A search finishing in another tab must not resurrect a forgotten selection.
      if (signal.aborted || read(local, name) !== raw || read(local, generationKey) !== generation) return;
      try {
        const next = JSON.stringify({ publicKey, accountId, notes, generation });
        local.setItem(name, next);
        raw = next;
      } catch { /* No persistent hints. */ }
    },
    forget(reason) {
      const current = read(local, name);
      if (read(local, generationKey) !== generation) return;
      const saved = parseHint(current, generation);
      if (reason !== 'multiple' && hint && saved && (saved.accountId !== hint.accountId || saved.publicKey !== hint.publicKey)) return;
      if (current) clear(local, name, current);
      // Even if no hint exists yet, invalidate concurrent first-time discoveries.
      try { local.setItem(generationKey, crypto.randomUUID()); } catch { /* Storage is optional. */ }
    },
  };
}
