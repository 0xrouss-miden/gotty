import {
  AccountId, InputNote, NoteFile, NoteId, NoteTag, NoteType, Word, type MidenClient, type RpcClient,
} from '@miden-sdk/miden-sdk';
import { PilotError } from '../errors.ts';
import { nativeHandleScope, withNativeHandles } from '../native-handles.ts';
import { payeeMatcher, payeeScripts } from './assets.ts';

/** The blocks this browser has searched for one account, both ends included, and the notes left to claim in them. */
export type SearchedNotes = { from: number; to: number; open: string[]; scripts: string };

type NodeReads = Pick<RpcClient, 'syncNotes' | 'getNotesById' | 'getNullifierCommitHeights'>;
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
  #searched: SearchedNotes;
  readonly #open = new Set<string>();
  readonly #found: Uint8Array[] = [];
  #running?: Promise<void>;
  #complete = false;

  constructor(io: SearchServices) {
    this.#io = io;
    const scripts = payeeScripts().join(), { saved, height } = io;
    this.#searched = continues(saved, height, scripts) ? saved : unsearched(height, scripts);
  }

  /** Start the search, or continue one that failed. A failure leaves the rest for the next call. */
  resume(): Promise<void> {
    if (this.#complete) return Promise.resolve();
    return this.#running ??= this.#search().then(() => { this.#complete = true; }, () => undefined)
      .finally(() => { this.#running = undefined; });
  }

  /** The caller reserves the store. Returns true once it holds every earlier payment. */
  async importFound({ notes }: Pick<MidenClient, 'notes'>): Promise<boolean> {
    // Each import makes several requests. Leave the rest for the next call, so many payments cannot hold up the account.
    for (const bytes of this.#found.splice(0, 10)) {
      const file = NoteFile.deserialize(bytes);
      try { await notes.import(file); }
      catch { this.#found.push(bytes); }
      finally { file.free?.(); }
      this.#io.check();
    }
    return this.#complete && !this.#found.length;
  }

  async #search(): Promise<void> {
    const { height } = this.#io, { open, scripts } = this.#searched;
    // A session starts with an empty store, so read again what earlier sessions left unclaimed.
    const unclaimed = open.filter(id => !this.#open.has(id));
    // If any is not a payment to this account, the record is damaged or belongs to another chain.
    if (await this.#collect(unclaimed) !== unclaimed.length) this.#searched = unsearched(height, scripts);
    await this.#scan(this.#searched.to + 1, height);
    this.#remember(this.#searched.from);
    await this.#scan(0, this.#searched.from - 1, from => this.#remember(from));
  }

  /** Start with the latest blocks, so a recent payment does not wait for the whole search. */
  async #scan(first: number, last: number, searched?: (from: number) => void): Promise<void> {
    const { rpc, accountId, check } = this.#io;
    for (let blocks = 100_000, to = last; to >= first;) {
      const from = Math.max(first, to - blocks + 1);
      const ids = await listPublicNotes(rpc, accountId, from, to).catch(error => {
        // The client refuses to list too many notes at once.
        if (from < to && String(error).includes('rpc pagination error')) return undefined;
        throw error;
      });
      check();
      // An interrupted search repeats its last step, so keep each step short.
      if (!ids || (ids.length > 2_000 && from < to)) { blocks = Math.ceil((to - from) / 10); continue; }
      if (await this.#collect(ids) === undefined) throw new PilotError('Miden did not return every public note.');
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
    // The node returns up to 100 notes per request. A closed session stops at the next one.
    for (let at = 0; at < ids.length; at += 100) {
      const notes = await readReceived(rpc, accountId, ids.slice(at, at + 100), check);
      if (!notes) return;
      received.push(...notes);
    }
    if (!received.length) return 0;
    const spent = await readSpent(rpc, received.map(note => note.nullifier), check);
    for (const { id, nullifier, file } of received) {
      if (spent.has(nullifier) || this.#open.has(id)) continue;
      this.#open.add(id);
      this.#found.push(file);
    }
    return received.length;
  }

  #remember(from: number): void {
    this.#searched = { ...this.#searched, from, to: this.#io.height, open: [...this.#open] };
    this.#io.save?.(this.#searched);
  }
}

function unsearched(height: number, scripts: string): SearchedNotes {
  return { from: height + 1, to: height, open: [], scripts };
}

/** Search again after damaged data, a new chain, or an SDK update that recognizes other payments. */
function continues(saved: SearchServices['saved'], height: number, scripts: string): saved is SearchedNotes {
  const { from = -1, to = -1, open, scripts: known } = saved ?? {};
  return Number.isSafeInteger(from) && Number.isSafeInteger(to) && from >= 0 && to >= 0 && from <= to + 1 && to <= height &&
    known === scripts && Array.isArray(open) && open.every(isNoteId);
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

type ReceivedNote = { id: string; nullifier: string; file: Uint8Array };

/** Read the content of these notes and keep the ones addressed to this account. Returns nothing if the node omits any. */
async function readReceived(rpc: NodeReads, accountId: string, ids: string[], check: () => void): Promise<ReceivedNote[] | undefined> {
  const scope = nativeHandleScope(), { own } = scope;
  try {
    const fetched = (await rpc.getNotesById(ids.map(id => NoteId.fromHex(id)))).map(own);
    check();
    const missing = new Set(ids), isPayee = payeeMatcher(accountId, own);
    const received = fetched.flatMap(({ noteId, note, inclusionProof }) => {
      const id = own(noteId).toString(), proof = own(inclusionProof);
      if (!note) return [];
      missing.delete(id);
      if (!isPayee(own(own(note).recipient()))) return [];
      const file = own(NoteFile.fromInputNote(own(InputNote.authenticated(note, proof))));
      return [{ id, nullifier: own(note.nullifier()).toHex(), file: Uint8Array.from(file.serialize()) }];
    });
    return missing.size ? undefined : received;
  } finally { scope.close(); }
}

async function readSpent(rpc: NodeReads, nullifiers: string[], check: () => void): Promise<Set<string>> {
  const scope = nativeHandleScope(), { own } = scope;
  try {
    const updates = (await rpc.getNullifierCommitHeights(nullifiers.map(value => Word.fromHex(value)), 0)).map(own);
    check();
    return new Set(updates.map(update => own(update.nullifier()).toHex()));
  } finally { scope.close(); }
}
