// A wallet read, access prompt or local signing request can outlive the
// session. Stop waiting so the next session can acquire the funding lock.
// Never detach a broadcast. Its eventual hash belongs to the saved attempt.
export function waitForPreparation<T>(signal: AbortSignal, pending: Promise<T>) {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    void pending.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}
