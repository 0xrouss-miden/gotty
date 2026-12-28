export type ClockReading = { elapsed: number; wall: number };

export function readClock(): ClockReading {
  return { elapsed: performance.now(), wall: Date.now() };
}

/** Some devices pause the monotonic timer during sleep. Use the earlier
 * limit so neither suspension nor a wall-clock rollback adds signing time. */
export class Deadline {
  #elapsed = Infinity;
  #wall = Infinity;

  constructor(remainingMs = Infinity) {
    this.limit(readClock(), remainingMs);
  }

  limit(start: ClockReading, remainingMs: number) {
    this.#elapsed = Math.min(this.#elapsed, start.elapsed + remainingMs);
    this.#wall = Math.min(this.#wall, start.wall + remainingMs);
  }

  get expired() {
    return performance.now() >= this.#elapsed || Date.now() >= this.#wall;
  }
}
