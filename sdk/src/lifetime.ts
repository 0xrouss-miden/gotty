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
