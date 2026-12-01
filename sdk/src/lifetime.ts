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
