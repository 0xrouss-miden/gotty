/** Elapsed time keeps counting during wallet prompts and storage writes.
 * A later reading can shorten a submission's lifetime, never extend it. */
export class Deadline {
  #until: number;

  constructor(remainingMs = Infinity) {
    this.#until = performance.now() + remainingMs;
  }

  limit(startedMs: number, remainingMs: number) {
    this.#until = Math.min(this.#until, startedMs + remainingMs);
  }

  get expired() {
    return performance.now() >= this.#until;
  }
}
