import {
  AccountId, InputNote, NoteFile, NoteId, NoteTag, NoteType, Word, type MidenClient, type RpcClient,
} from '@miden-sdk/miden-sdk';
import { nativeHandleScope, withNativeHandles } from '../native-handles.ts';
import { rpcTip } from '../operation-recovery/chain.ts';
import { isBlock } from '../operation-recovery/handle.ts';
import { storedNoteStatus } from '../notes/stored.ts';
import { payeeMatcher, payeeScripts } from './assets.ts';
import type { AccountSnapshot } from './types.ts';

type Interval = [from: number, to: number];
type PendingPayment = { id: string; file?: Uint8Array };
/** The covered blocks, inclusive, minus any intervals whose listed notes the RPC omitted. */
export type SearchedNotes = { from: number; to: number; open: string[]; scripts: string; pending?: Interval[] };

type NodeReads = Pick<RpcClient, 'syncNotes' | 'getNotesById' | 'getNullifierCommitHeights' | 'getBlockHeaderByNumber'>;
type SearchServices = {
  rpc: NodeReads;
  accountId: string;
  /** The last block to search. Later ones arrive through the normal sync. */
  height: number;
  check: () => void;
  /** Browser storage can hold anything here. */
  saved?: Partial<SearchedNotes> | null;
  save?: (searched: SearchedNotes) => void;
};

/**
 * Find the public payments that arrived before this session. Miden lists notes by a short tag that accounts share,
 * and only a note's content names its recipient. An account can have to read thousands of notes sent to others.
 * The search never uses the session store, so the account stays available while it runs.
 */
export class NoteSearch {
  readonly #io: SearchServices;
  readonly #scripts = payeeScripts().join();
  #searched: SearchedNotes;
  readonly #open = new Set<string>();
  readonly #found: PendingPayment[] = [];
  readonly #failedImports = new Set<PendingPayment>();
  #failed = false;
  #running?: Promise<void>;
  #complete = false;

  constructor(io: SearchServices) {
    this.#io = io;
    const { saved, height } = io;
    this.#searched = continues(saved, height, this.#scripts) ? saved : unsearched(height, this.#scripts);
  }

  get error(): AccountSnapshot['recoveryError'] {
    if (this.#failed) return 'search_failed';
    if (this.#searched.pending?.length) return 'missing_notes';
    if (this.#failedImports.size) return 'import_failed';
  }

  /** Start the search, or continue one that failed. A failure leaves the rest for the next call. */
  resume(): Promise<void> {
    if (this.#complete) return Promise.resolve();
    return this.#running ??= this.#search().then(() => {
      this.#failed = false;
      this.#complete = !this.#searched.pending?.length;
    }, () => { this.#failed = true; })
      .finally(() => { this.#running = undefined; });
  }

  /** The caller reserves the store. Returns true once it holds every earlier payment. */
  async importFound({ notes }: Pick<MidenClient, 'notes'>): Promise<boolean> {
    this.#io.check();
    // Each import makes several requests. Leave the rest for the next call, so many payments cannot hold up the account.
    for (let left = Math.min(this.#found.length, 10); left > 0; left--) {
      const payment = this.#found.shift()!;
      if (await this.#import(notes, payment).catch(() => false)) this.#failedImports.delete(payment);
      else {
        this.#failedImports.add(payment);
        this.#found.push(payment);
      }
      this.#io.check();
    }
    return this.#complete && !this.#found.length;
  }

  async #import(notes: MidenClient['notes'], payment: PendingPayment): Promise<boolean> {
    const { rpc, accountId, check } = this.#io;
    if (!payment.file) {
      const { received } = await readReceived(rpc, accountId, [payment.id], check);
      check();
      if (!received.length) return false;
      payment.file = received[0].file;
    }
    const scope = nativeHandleScope(), { own } = scope;
    try {
      const imported = await notes.import(own(NoteFile.deserialize(payment.file)));
      check();
      // Import can return the requested ID while storing an invalid proof. Ask for fresh
      // evidence on the next pass without scanning the tag or repeating a neighbor's import.
      if (imported !== payment.id) return false;
      const record = await notes.get(payment.id);
      if (record) own(record);
      check();
      if (storedNoteStatus(record, payment.id)) return true;
      delete payment.file;
      return false;
    } finally { scope.close(); }
  }

  async #search(): Promise<void> {
    const { height } = this.#io, { open } = this.#searched;
    // A session starts with an empty store, so read again what earlier sessions left unclaimed.
    const unclaimed = open.filter(id => !this.#open.has(id));
    // If any is not a payment to this account, the record is damaged or belongs to another chain.
    if (await this.#collect(unclaimed) !== unclaimed.length) this.#searched = unsearched(height, this.#scripts);
    // Keep omissions as explicit holes in the checkpoint. Each gets one retry per pass while older blocks advance.
    const pending: Interval[] = [];
    await this.#scan(this.#searched.to + 1, height, pending);
    for (const [from, to] of this.#searched.pending ?? []) await this.#scan(from, to, pending);
    this.#remember(this.#searched.from, pending);
    await this.#scan(0, this.#searched.from - 1, pending, from => this.#remember(from, pending));
  }

  /** Start with the latest blocks, so a recent payment does not wait for the whole search. */
  async #scan(first: number, last: number, pending: Interval[], searched?: (from: number) => void): Promise<void> {
    const { rpc, accountId, check } = this.#io;
    for (let blocks = 100_000, to = last; to >= first;) {
      const from = Math.max(first, to - blocks + 1);
      check();
      const ids = await listPublicNotes(rpc, accountId, from, to).catch(error => {
        // The client refuses to list too many notes at once.
        if (from < to && String(error).includes('rpc pagination error')) return undefined;
        throw error;
      });
      check();
      // An interrupted search repeats its last step, so keep each step short.
      if (!ids || (ids.length > 2_000 && from < to)) { blocks = Math.ceil((to - from) / 10); continue; }
      if (await this.#collect(ids) === undefined) pending.push([from, to]);
      searched?.(from);
      to = from - 1;
      // Aim for about 1,000 notes at a time, whether the tag is quiet or busy.
      blocks = Math.ceil(blocks * Math.min(10, 1_000 / (ids.length + 1)));
    }
  }

  /** Returns how many of these notes are payments to this account, or nothing if the node omits any. */
  async #collect(ids: string[]): Promise<number | undefined> {
    const { rpc, accountId, check } = this.#io;
    const received: ReceivedNote[] = [];
    let missing = false;
    // The node returns up to 100 notes per request. A closed session stops at the next one.
    for (let at = 0; at < ids.length; at += 100) {
      check();
      const batch = await readReceived(rpc, accountId, ids.slice(at, at + 100), check);
      missing ||= batch.missing;
      received.push(...batch.received);
    }
    if (!received.length) return missing ? undefined : 0;
    check();
    const spent = await readSpent(rpc, received.map(note => note.nullifier), check);
    // A concurrent claim can be newer than the search snapshot. Read the tip once for that batch.
    const tip = [...spent.values()].some(height => isBlock(height) && height > this.#io.height)
      ? await rpcTip(rpc) : this.#io.height;
    check();
    for (const { id, nullifier, file, block } of received) {
      if (spent.has(nullifier)) {
        const height = spent.get(nullifier);
        if (!isBlock(height) || height < block || height > tip) missing = true;
        continue;
      }
      if (this.#open.has(id)) continue;
      this.#open.add(id);
      this.#found.push({ id, file });
    }
    return missing ? undefined : received.length;
  }

  #remember(from: number, pending: Interval[]): void {
    this.#io.check();
    // Older versions only understand contiguous ranges. Make them start over on an incomplete record.
    const scripts = pending.length ? this.#scripts + ':pending' : this.#scripts;
    this.#searched = { from, to: this.#io.height, scripts, open: [...this.#open], ...(pending.length && { pending: [...pending] }) };
    this.#io.save?.(this.#searched);
  }
}

function unsearched(height: number, scripts: string): SearchedNotes {
  return { from: height + 1, to: height, open: [], scripts };
}

/** Search again after damaged data, a new chain, or an SDK update that recognizes other payments. */
function continues(saved: SearchServices['saved'], height: number, scripts: string): saved is SearchedNotes {
  const { from = -1, to = -1, open, scripts: known, pending = [] } = saved ?? {};
  let end = to;
  if (!Array.isArray(pending)) return false;
  for (const range of pending) {
    if (!Array.isArray(range) || range.length !== 2 || !range.every(Number.isSafeInteger) ||
        range[0] < from || range[0] > range[1] || range[1] > end) return false;
    end = range[0] - 1;
  }
  return Number.isSafeInteger(from) && Number.isSafeInteger(to) && from >= 0 && to >= 0 && from <= to + 1 && to <= height &&
    known === (pending.length ? scripts + ':pending' : scripts) && Array.isArray(open) && open.every(isNoteId);
}

function isNoteId(value: unknown): boolean {
  try { return typeof value === 'string' && withNativeHandles(own => own(NoteId.fromHex(value)).toString()) === value; }
  catch { return false; }
}

// The browser RPC takes ownership of the wrappers inside each array.

async function listPublicNotes(rpc: NodeReads, accountId: string, from: number, to: number): Promise<string[]> {
  const scope = nativeHandleScope(), { own } = scope;
  try {
    const tag = NoteTag.withAccountTarget(own(AccountId.fromHex(accountId)));
    return own(await rpc.syncNotes(from, to, [tag])).notes().map(own)
      .filter(note => note.noteType() === NoteType.Public).map(note => own(note.noteId()).toString());
  } finally { scope.close(); }
}

type ReceivedNote = { id: string; nullifier: string; file: Uint8Array; block: number };

/** Process every returned payment even if a different note in this batch was omitted. */
async function readReceived(rpc: NodeReads, accountId: string, ids: string[], check: () => void) {
  const scope = nativeHandleScope(), { own } = scope;
  try {
    const fetched = (await rpc.getNotesById(ids.map(id => NoteId.fromHex(id)))).map(own);
    check();
    // An unsolicited row cannot fill a gap. Keep ambiguous IDs pending and process their neighbors.
    const rows = new Map<string, typeof fetched[number] | undefined>();
    for (const row of fetched) {
      const id = own(row.noteId).toString();
      rows.set(id, rows.has(id) ? undefined : row);
    }
    const isPayee = payeeMatcher(accountId, own);
    const received: ReceivedNote[] = [];
    let missing = false;
    for (const id of new Set(ids)) {
      const row = rows.get(id), note = row?.note;
      if (!row || !note || own(own(note).id()).toString() !== id || own(note.metadata()).noteType() !== NoteType.Public) {
        missing = true;
        continue;
      }
      if (!isPayee(own(note.recipient()))) continue;
      const proof = own(row.inclusionProof);
      const block = own(proof.location()).blockNum();
      const input = own(InputNote.authenticated(note, proof));
      const file = own(NoteFile.fromInputNote(input));
      received.push({ id, block, nullifier: own(note.nullifier()).toHex(), file: Uint8Array.from(file.serialize()) });
    }
    return { missing, received };
  } finally { scope.close(); }
}

async function readSpent(rpc: NodeReads, nullifiers: string[], check: () => void) {
  const scope = nativeHandleScope(), { own } = scope;
  try {
    const updates = (await rpc.getNullifierCommitHeights(nullifiers.map(value => Word.fromHex(value)), 0)).map(own);
    check();
    const requested = new Set(nullifiers);
    const spent = new Map<string, number | undefined>();
    for (const update of updates) {
      const key = own(update.nullifier()).toHex();
      if (!requested.has(key)) continue;
      const height = update.blockNum();
      // Conflicting rows keep the range pending regardless of their order.
      spent.set(key, spent.has(key) && spent.get(key) !== height ? undefined : height);
    }
    return spent;
  } finally { scope.close(); }
}
