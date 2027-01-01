import { hexBytes } from '../hex.ts';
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
  return hexBytes(new Uint8Array(hash));
}

function read(storage: Storage, key: string) {
  // Only a successful read returning null establishes that a legacy key is absent.
  try { return storage.getItem(key); } catch { return undefined; }
}

function clear(storage: Storage, key: string, value: string) {
  try { if (read(storage, key) === value) storage.removeItem(key); } catch { /* Storage is optional. */ }
}

function parseSelection(raw: string | null | undefined): { generation: string | null; hint?: Hint } | undefined {
  if (!raw) return;
  try {
    const value = JSON.parse(raw);
    const generation = value?.generation ?? null;
    if (generation !== null && typeof generation !== 'string') return;
    if (generation !== null && Object.keys(value).length === 1) return { generation };
    if (typeof value?.publicKey === 'string' && /^0x0[23][a-f0-9]{64}$/i.test(value.publicKey) &&
        typeof value.accountId === 'string' && /^0x[a-f0-9]{30}$/.test(value.accountId)) {
      return { generation, hint: { publicKey: value.publicKey, accountId: value.accountId, notes: value.notes } };
    }
  } catch { /* Discover normally on malformed local data. */ }
}

// Keep the generation identifiable even between selections. Older clients ignore a
// record with no account. Never replace a hint that another tab has already saved.
function markEmpty(storage: Storage, key: string, generation: string) {
  if (read(storage, key) === null) storage.setItem(key, JSON.stringify({ generation }));
}

function sameAccount(a: Hint, b: Hint) {
  return a.accountId === b.accountId && a.publicKey === b.publicKey;
}

// Only used to retire a selection after multiple matches, never to resume or write one.
function canRetireSelection(raw: string | null | undefined, current: string | null | undefined,
  generation: string | null | undefined, active: string | null | undefined) {
  if (generation !== undefined && active !== undefined) return generation === active;
  if (current === undefined) return false;
  // An unchanged value may itself be stale. Rotate the marker to stop a pending write.
  if (current === null || current === raw) return true;
  const before = parseSelection(raw), after = parseSelection(current);
  if (!after?.hint || (active !== undefined && after.generation !== active)) return false;
  // Without a previous marker or hint, only a first-use write can be identified.
  const expected = generation === undefined ? before?.generation ?? null : generation;
  if (after.generation !== expected) return false;
  return !before?.hint || before.generation !== expected || sameAccount(before.hint, after.hint);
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
      if (signal.aborted) return null;
      const saved = read(tab, profile);
      if (!saved) return null;
      let publicKey: unknown;
      try { publicKey = JSON.parse(saved)?.[2]; } catch { return null; }
      if (typeof publicKey !== 'string' || saved !== marker(id, publicKey)) return null;
      // Logout must also retire a matching grant while IndexedDB is blocked.
      track(id, publicKey);
      const record = await db.load(key(id)).catch(() => null);
      if (signal.aborted || !record || record.id !== key(id) || record.publicKey !== publicKey ||
          read(tab, profile) !== saved) return null;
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

// Importing the Guardian store also initializes Miden WASM. A rejected wallet check never needs it.
function grantDatabase(): SessionKeyStore {
  let database: Promise<SessionKeyStore> | undefined;
  const open = () => database ??= import('./guardian.ts')
    .then(({ IndexedDbSessionKeyStore }) => new IndexedDbSessionKeyStore('gotty-guardian-grants'));
  return {
    async load(id) { return (await open()).load(id); },
    async save(record) { await (await open()).save(record); },
    async remove(id, publicKey) { await (await open()).remove(id, publicKey); },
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
  const fields = [profile, address.toLowerCase(), network.guardianUrl, network.rpcUrl,
    network.network === 'mainnet' ? network.tokenId.toLowerCase() : network.tokenId, network.proverUrl, network.noteTransportUrl ?? ''];
  // A v1 key is the original Testnet namespace. Never probe it while connecting to another deployment.
  const name = network.network === 'mainnet'
    ? 'gotty:reconnect:2:' + await digest([network.network, network.genesisCommitment!, network.guardianCommitment!, ...fields])
    : 'gotty:reconnect:1:' + await digest(fields);
  let local: Storage;
  try { local = window.localStorage; } catch { return; }
  // Keep the generation separate so a stale writer cannot overwrite an invalidation
  // between its last check and setItem. Legacy hints belong to the initial generation.
  const generationKey = name + ':generation';
  let raw = read(local, name);
  const generation = read(local, generationKey);
  const readable = raw !== undefined && generation !== undefined;
  const parsed = parseSelection(raw);
  const hint = parsed && parsed.generation === generation ? parsed.hint : undefined;
  // Earlier versions left only the marker after forgetting an account.
  const needsRepair = raw === null ? generation !== null : !parsed || parsed.generation !== generation;
  let store: SessionKeyStore | undefined;
  if (readable && session && !signal.aborted) {
    try {
      const tab = window.sessionStorage;
      store = grantStore(grantDatabase(), tab, name, await digest([name, session]), signal);
    } catch { /* Without tab storage, reconnect with a fresh grant. */ }
  }
  return {
    hint, store,
    remember({ publicKey, accountId, notes }) {
      // A search finishing in another tab must not resurrect a forgotten selection.
      if (signal.aborted || !readable || read(local, name) !== raw || read(local, generationKey) !== generation) return;
      try {
        // A stale or damaged record cannot identify the generation to a concurrent
        // chooser. Repair it first and leave caching to the next discovery.
        if (needsRepair) {
          if (typeof raw === 'string') clear(local, name, raw);
          if (generation) markEmpty(local, name, generation);
          return;
        }
        const next = JSON.stringify({ publicKey, accountId, notes, generation });
        local.setItem(name, next);
        // An invalidation can race the write across tabs. Leave a newer choice alone.
        const active = read(local, generationKey);
        if (active !== generation) {
          clear(local, name, next);
          if (active) markEmpty(local, name, active);
          return;
        }
        raw = next;
      } catch { /* No persistent hints. */ }
    },
    forget(reason) {
      const current = read(local, name);
      const active = read(local, generationKey);
      if (reason === 'multiple') {
        if (!canRetireSelection(raw, current, generation, active)) return;
      } else {
        if (!readable || current === undefined || active !== generation) return;
        const saved = parseSelection(current);
        if (hint && saved?.hint && saved.generation === generation && !sameAccount(saved.hint, hint)) return;
      }
      if (current) clear(local, name, current);
      // Even if no hint exists yet, invalidate concurrent first-time discoveries.
      try {
        const next = crypto.randomUUID();
        local.setItem(generationKey, next);
        markEmpty(local, name, next);
      } catch { /* Storage is optional. */ }
    },
  };
}
