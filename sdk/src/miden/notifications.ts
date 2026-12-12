/** UI notifications must never change the outcome of a wallet operation.
 * Keep consent, checkpoint and storage callbacks on their awaited paths.
 */
export function notify(deliver: () => void): void {
  try {
    // A host may provide an async function even for a void callback.
    const result: unknown = deliver();
    if (result !== undefined) void Promise.resolve(result).catch(report);
  } catch (error) {
    report(error);
  }
}

function report(error: unknown): void {
  try {
    if (typeof globalThis.reportError === 'function') globalThis.reportError(error);
    else console.warn('A Gotty notification callback failed.');
  } catch {
    // The host also controls its error reporter.
  }
}
