/** A caller may cancel its own request without ending the session. */
export function sessionSignal(session: AbortSignal, caller?: AbortSignal): AbortSignal {
  return caller ? AbortSignal.any([session, caller]) : session;
}

/** A wallet prompt can remain open after its host session ends. */
export function whileActive<T>(signal: AbortSignal, action: () => T | Promise<T>): Promise<T> {
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    const run = async () => {
      try {
        const value = await action();
        signal.throwIfAborted();
        resolve(value);
      } catch (error) {
        reject(error);
      } finally {
        signal.removeEventListener('abort', abort);
      }
    };
    void run();
  });
}

/** Enforce the budget at I/O boundaries even when the event loop could not dispatch the timer. */
export function createReadDeadline(milliseconds: number, reason: unknown) {
  const end = performance.now() + milliseconds;
  const controller = new AbortController();
  const expire = () => controller.abort(reason);
  const timer = setTimeout(expire, milliseconds);
  return {
    signal: controller.signal,
    check() {
      if (performance.now() >= end) expire();
      controller.signal.throwIfAborted();
    },
    clear() { clearTimeout(timer); },
  };
}

/** Poll only completed reads. A busy read uses the same interval and total deadline as a pending result. */
export async function pollUntil<T>(read: () => Promise<T | undefined>, lifetime: AbortSignal,
  intervalMs: number, timeoutMs: number): Promise<T> {
  lifetime.throwIfAborted();
  for (const ms of [intervalMs, timeoutMs]) {
    if (!Number.isSafeInteger(ms) || ms < 1 || ms > 2_147_483_647) throw new RangeError('Use a positive timer interval up to 2147483647 ms.');
  }
  const deadline = createReadDeadline(timeoutMs, new DOMException('Inclusion is still unverified. Check the same operation again.', 'TimeoutError'));
  const signal = AbortSignal.any([lifetime, deadline.signal]);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    for (;;) {
      deadline.check();
      const result = await whileActive(signal, read);
      deadline.check();
      signal.throwIfAborted();
      if (result !== undefined) return result;
      await whileActive(signal, () => new Promise<void>(resolve => { timer = setTimeout(resolve, intervalMs); }));
    }
  } finally {
    clearTimeout(timer);
    deadline.clear();
  }
}
