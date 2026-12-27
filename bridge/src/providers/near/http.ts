/** Enforce the limit on decoded bytes, including requests without Content-Length. */
export async function boundedJson(message: Request | Response, limit = 32_768): Promise<unknown> {
  const reader = message.body?.getReader();
  if (!reader) throw new Error('Empty response.');
  const bytes = new Uint8Array(limit);
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length)));
      if (length + value.length > limit) throw new Error('Body too large.');
      bytes.set(value, length);
      length += value.length;
    }
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
}

export function requestOptions(signal: AbortSignal, body?: unknown, timeout = 20_000): RequestInit {
  signal.throwIfAborted();
  return {
    ...(body === undefined ? { method: 'GET' } : {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]),
    redirect: 'error', cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer',
  };
}
