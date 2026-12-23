import { sessionSignal, whileActive } from '../../lifetime.ts';
import { notify } from '../../notifications.ts';
import type { createAccountAuthority } from '../guardian/authority.ts';
import { AccountConflictError, GuardianSessionEndedError } from '../errors.ts';
import type { WatchOptions } from './types.ts';

type Listener<T> = Pick<WatchOptions<T>, 'onSnapshot' | 'onError'> & {
  intervalMs: number;
  stop: () => void;
};

const maxQueuedReads = 32;
type ReadAuthority = Pick<ReturnType<typeof createAccountAuthority>, 'signal' | 'assertActive' | 'readOnly'>;
export type ForegroundOptions = {
  /** The action enforces its own lifetime and may return a previously dispatched request's outcome after close. */
  preserveOutcomeOnClose?: true;
  /** Pass only when abort releases the caller and stops awaiting host callbacks while native work drains. */
  drainOnAbort?: AbortSignal;
};

/** Shares full account reads and reserves the WASM store for foreground operations. */
export class AccountObserver<T> {
  readonly #authority: ReadAuthority;
  readonly #load: () => Promise<T>;
  readonly #listeners = new Set<Listener<T>>();
  #timer?: ReturnType<typeof setTimeout>;
  #lastRead?: number;
  #reading?: Promise<T>;
  #activeRead?: Promise<unknown>;
  readonly #queuedReads: { start: () => void; reject: (reason: unknown) => void }[] = [];
  #foreground?: { job: Promise<unknown>; drainOnAbort?: AbortSignal };

  constructor(authority: ReadAuthority, load: () => Promise<T>) {
    this.#authority = authority;
    this.#load = load;
    authority.signal.addEventListener('abort', this.#onEnd, { once: true });
  }

  watch({ onSnapshot, onError, signal, intervalMs = 10_000 }: WatchOptions<T>): () => void {
    this.#authority.assertActive();
    if (!Number.isSafeInteger(intervalMs) || intervalMs < 1 || intervalMs > 2_147_483_647) {
      throw new RangeError('intervalMs must be an integer between 1 and 2147483647.');
    }
    if (signal?.aborted) return () => {};
    const stop = () => {
      if (!this.#listeners.delete(listener)) return;
      signal?.removeEventListener('abort', stop);
      if (!this.#listeners.size) this.#lastRead = undefined;
      this.#schedule();
    };
    const listener = { onSnapshot, onError, intervalMs, stop };
    this.#listeners.add(listener);
    signal?.addEventListener('abort', stop, { once: true });
    this.#schedule();
    return stop;
  }

  async refresh(): Promise<T> {
    this.#authority.assertActive();
    if (!this.#reading) {
      // A reservation may displace the request before it ever samples the account.
      let started = false;
      this.#reading = this.#queueRead(() => {
        started = true;
        return this.#load();
      }).then(snapshot => {
        // Share the native read. Every UI consumer owns its own plain snapshot, including nested assets and notes.
        this.#notify(listener => listener.onSnapshot(structuredClone(snapshot)));
        return snapshot;
      }, error => {
        if (started && !this.#authority.signal.aborted) {
          this.#notify(listener => listener.onError?.(error));
        }
        throw error;
      }).finally(() => {
        this.#reading = undefined;
        if (started) this.#lastRead = this.#listeners.size ? Date.now() : undefined;
        this.#schedule();
      });
    }
    const read = this.#reading;
    return whileActive(this.#authority.signal, async () => structuredClone(await read));
  }

  /** Explicit account queries share the signer and store with snapshots, without doing a full sync. */
  async read<R>(action: () => Promise<R>, caller?: AbortSignal): Promise<R> {
    this.#authority.assertActive();
    const active = sessionSignal(this.#authority.signal, caller);
    active.throwIfAborted();
    const request = this.#queueRead(() => { active.throwIfAborted(); return action(); }, caller);
    return whileActive(active, () => request);
  }

  #queueRead<R>(action: () => Promise<R>, caller?: AbortSignal): Promise<R> {
    // A checkpoint or disclosure callback may be awaiting this read from inside the reservation.
    // When a scoped abort has released all awaited host callbacks a new read can wait for native cleanup.
    if (!this.#foreground?.drainOnAbort?.aborted) this.#assertAvailable();
    this.#clearTimer();
    if (!this.#activeRead && !this.#foreground) return this.#startRead(action);
    if (this.#queuedReads.length >= maxQueuedReads) throw new AccountConflictError('account_busy');
    return new Promise<R>((resolve, reject) => {
      // A dismissed panel should immediately give up its slot, even while the active native read drains.
      const cancel = () => {
        const index = this.#queuedReads.indexOf(request);
        if (index >= 0) this.#queuedReads.splice(index, 1);
        reject(caller?.reason);
      };
      const detach = () => caller?.removeEventListener('abort', cancel);
      const request = {
        start: () => { detach(); void this.#startRead(action).then(resolve, reject); },
        reject: (reason: unknown) => { detach(); reject(reason); },
      };
      this.#queuedReads.push(request);
      caller?.addEventListener('abort', cancel, { once: true });
    });
  }

  #startRead<R>(action: () => Promise<R>): Promise<R> {
    const read = Promise.resolve().then(() => this.#run(() => this.#authority.readOnly(action))).finally(() => {
      this.#activeRead = undefined;
      this.#schedule();
    });
    this.#activeRead = read;
    return read;
  }

  async exclusive<R>(action: () => Promise<R>, { preserveOutcomeOnClose, drainOnAbort }: ForegroundOptions = {}): Promise<R> {
    this.#authority.assertActive();
    this.#assertAvailable();
    this.#clearTimer();
    // Reserve immediately, even if a read is draining or failed transiently.
    const previous = this.#activeRead?.catch(() => undefined) ?? Promise.resolve();
    const job = previous.then(() => this.#run(action, preserveOutcomeOnClose)).finally(() => {
      this.#foreground = undefined;
      this.#schedule();
    });
    this.#foreground = { job, drainOnAbort };
    // A host callback might already hold one of these promises. Leaving it behind the
    // foreground job would create the same cycle as accepting a new read inside it.
    if (this.#queuedReads.length) this.#rejectQueuedReads(new AccountConflictError('account_busy'));
    return preserveOutcomeOnClose ? job : whileActive(this.#authority.signal, () => job);
  }

  /** close() waits for the underlying WASM work even after callers observe the abort. */
  async drain(): Promise<void> {
    await Promise.allSettled([this.#foreground?.job, this.#activeRead, this.#reading]);
  }

  async #run<R>(action: () => Promise<R>, preserveOutcomeOnClose = false): Promise<R> {
    this.#authority.assertActive();
    const result = await action();
    if (!preserveOutcomeOnClose) this.#authority.assertActive();
    return result;
  }

  #assertAvailable(): void {
    if (this.#foreground) throw new AccountConflictError('account_busy');
  }

  #rejectQueuedReads(reason: unknown): void {
    for (const request of this.#queuedReads.splice(0)) request.reject(reason);
  }

  #onEnd = () => {
    const reason = this.#authority.signal.reason;
    this.#rejectQueuedReads(reason);
    if (reason instanceof GuardianSessionEndedError) this.#notify(listener => listener.onError?.(reason));
    for (const listener of this.#listeners) listener.stop();
  };

  #notify(deliver: (listener: Listener<T>) => void): void {
    for (const listener of [...this.#listeners]) {
      if (!this.#listeners.has(listener)) continue;
      notify(() => deliver(listener));
    }
  }

  #clearTimer(): void {
    if (this.#timer !== undefined) clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  #schedule(): void {
    this.#clearTimer();
    if (this.#activeRead || this.#foreground || this.#authority.signal.aborted) return;
    const next = this.#queuedReads.shift();
    if (next) { next.start(); return; }
    if (this.#reading || !this.#listeners.size) return;
    let intervalMs = Infinity;
    for (const listener of this.#listeners) intervalMs = Math.min(intervalMs, listener.intervalMs);
    const delay = this.#lastRead === undefined ? 0 : Math.max(0, this.#lastRead + intervalMs - Date.now());
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      // refresh() delivers read errors and schedules the next sample.
      void this.refresh().catch(() => undefined);
    }, delay);
  }
}
