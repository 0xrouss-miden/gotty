import {
  PAYMENT_PROTOCOL, PaymentHostError, isPaymentRequestId, paymentOrigin, readPaymentResponse,
  type PaymentAccount, type PaymentRequestFrame, type PaymentRequestStatus,
} from './protocol.ts';

export { PaymentHostError } from './protocol.ts';
export type { PaymentErrorCode, PaymentRequestStatus } from './protocol.ts';

export type PaymentHostConnection = PaymentAccount & {
  requestPayment(requestId: string, transaction: unknown): Promise<PaymentRequestStatus>;
  getPaymentStatus(requestId: string): Promise<PaymentRequestStatus>;
  close(): void;
};

type PendingPayment = {
  method: 'requestPayment' | 'getPaymentStatus';
  requestId: string;
  timer: number;
  resolve(status: PaymentRequestStatus): void;
  reject(error: unknown): void;
};

/** Call from the merchant's iframe after the user chooses to connect to its payment host. */
export async function connectPaymentHost({ hostOrigin, signal }: { hostOrigin: string; signal: AbortSignal }): Promise<PaymentHostConnection> {
  signal.throwIfAborted();
  const origin = paymentOrigin(hostOrigin);
  if (typeof window === 'undefined' || window.parent === window || window.origin === 'null' ||
      origin === paymentOrigin(window.location.origin)) throw new PaymentHostError('invalid_request');
  const host = window.parent;
  const base = { protocol: PAYMENT_PROTOCOL, version: 1, nonce: crypto.randomUUID() } as const;
  const connect: PaymentRequestFrame = { ...base, messageId: crypto.randomUUID(), type: 'request', method: 'connect' };
  const pending = new Map<string, PendingPayment>();
  let closed = false, connected = false;
  let retry: number, timeout: number;
  let accept!: (account: PaymentAccount) => void, decline!: (reason: unknown) => void;
  const account = new Promise<PaymentAccount>((resolve, reject) => { accept = resolve; decline = reject; });

  function clearHandshake() {
    window.clearInterval(retry);
    window.clearTimeout(timeout);
  }
  function finish(messageId: string, item: PendingPayment) {
    pending.delete(messageId);
    window.clearTimeout(item.timer);
  }
  function stop(notifyHost: boolean, reason: unknown) {
    if (closed) return;
    closed = true;
    clearHandshake();
    window.removeEventListener('message', receive);
    window.removeEventListener('pagehide', close);
    signal.removeEventListener('abort', aborted);
    decline(reason);
    for (const [id, item] of pending) {
      finish(id, item);
      item.reject(reason);
    }
    if (notifyHost) {
      try {
        const goodbye: PaymentRequestFrame = { ...base, messageId: crypto.randomUUID(), type: 'request', method: 'disconnect' };
        host.postMessage(goodbye, origin);
      } catch { /* The embedding window may already be gone. */ }
    }
  }
  function close() { stop(true, new PaymentHostError('disconnected')); }
  function aborted() { stop(true, signal.reason); }
  function receive(event: MessageEvent) {
    if (closed || event.source !== host || event.origin !== origin) return;
    const reply = readPaymentResponse(event.data);
    if (!reply || reply.nonce !== base.nonce) return;
    if (reply.type === 'event') { stop(false, new PaymentHostError('disconnected')); return; }
    if (reply.method === 'connect') {
      if (connected || reply.messageId !== connect.messageId) return;
      if (reply.type === 'error') { stop(false, new PaymentHostError(reply.code)); return; }
      clearHandshake();
      connected = true;
      accept(reply.result);
      return;
    }
    const item = pending.get(reply.messageId);
    if (!item || reply.method !== item.method || reply.requestId !== item.requestId) return;
    if (reply.type === 'error' && reply.code === 'disconnected') { stop(false, new PaymentHostError(reply.code)); return; }
    finish(reply.messageId, item);
    if (reply.type === 'error') item.reject(new PaymentHostError(reply.code));
    else item.resolve(reply.result);
  }
  function hello() {
    if (connected || closed) return;
    try { host.postMessage(connect, origin); } catch { stop(false, new PaymentHostError('unavailable')); }
  }
  function query(method: PendingPayment['method'], requestId: string, transaction?: unknown): Promise<PaymentRequestStatus> {
    if (closed) return Promise.reject(new PaymentHostError('disconnected'));
    if (!isPaymentRequestId(requestId)) return Promise.reject(new PaymentHostError('invalid_request'));
    const messageId = crypto.randomUUID();
    const fields = { ...base, messageId, type: 'request' as const, requestId };
    const message: PaymentRequestFrame = method === 'requestPayment' ? { ...fields, method, transaction } : { ...fields, method };
    return new Promise((resolve, reject) => {
      const timer = window.setTimeout(() => {
        pending.delete(messageId);
        // A payment may have reached the host. A status check needs an actual reply from it.
        if (method === 'requestPayment') resolve({ status: 'unknown' });
        else reject(new PaymentHostError('unavailable'));
      }, 60_000);
      const item = { method, requestId, timer, resolve, reject };
      pending.set(messageId, item);
      try { host.postMessage(message, origin); }
      catch {
        finish(messageId, item);
        reject(new PaymentHostError('invalid_request'));
      }
    });
  }

  window.addEventListener('message', receive);
  window.addEventListener('pagehide', close);
  signal.addEventListener('abort', aborted, { once: true });
  // An explicit grant can be attached after the iframe loads. Only this idempotent handshake is retransmitted.
  retry = window.setInterval(hello, 500);
  timeout = window.setTimeout(() => stop(true, new PaymentHostError('unavailable')), 8_000);
  hello();
  const selected = await account;
  signal.throwIfAborted();
  if (closed) throw new PaymentHostError('disconnected');
  return Object.freeze({ ...selected, requestPayment: (id: string, transaction: unknown) => query('requestPayment', id, transaction),
    getPaymentStatus: (id: string) => query('getPaymentStatus', id), close });
}
