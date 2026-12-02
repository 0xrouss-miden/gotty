import {
  PAYMENT_PROTOCOL, PaymentHostError, isPaymentRequestId, isPrivateSwapGrant, paymentOrigin, privateSwapFeatures, readPaymentResponse,
  type PaymentAccount, type PaymentRequestFrame, type PaymentRequestStatus, type SwapPaymentAccount,
} from './protocol.ts';
import { copyPublicPayment } from './payment.ts';
import { copyPrivateSwap } from './swap.ts';

export { PaymentHostError } from './protocol.ts';
export type { PaymentErrorCode, PaymentRequestStatus } from './protocol.ts';

export type PaymentHostConnection = PaymentAccount & {
  requestPayment(requestId: string, transaction: unknown): Promise<PaymentRequestStatus>;
  getPaymentStatus(requestId: string): Promise<PaymentRequestStatus>;
  close(): void;
};
export type SwapPaymentHostConnection = PaymentHostConnection & SwapPaymentAccount & {
  requestSwapFill(requestId: string, transaction: unknown): Promise<PaymentRequestStatus>;
};

type PendingPayment = {
  method: 'requestPayment' | 'getPaymentStatus' | 'requestSwapFill';
  requestId: string;
  timer: number;
  resolve(status: PaymentRequestStatus): void;
  reject(error: unknown): void;
};
type HostOptions = { hostOrigin: string; signal: AbortSignal };

/** Call from the merchant's iframe after the user chooses to connect to its payment host. */
export function connectPaymentHost(options: HostOptions & { requiredFeatures?: undefined }): Promise<PaymentHostConnection>;
/** The private method becomes available only after this host grants it for the selected account. */
export function connectPaymentHost(options: HostOptions & { requiredFeatures: typeof privateSwapFeatures }): Promise<SwapPaymentHostConnection>;
export async function connectPaymentHost({ hostOrigin, signal, requiredFeatures }: HostOptions & {
  requiredFeatures?: typeof privateSwapFeatures;
}): Promise<PaymentHostConnection | SwapPaymentHostConnection> {
  signal.throwIfAborted();
  if (requiredFeatures !== undefined && !isPrivateSwapGrant(requiredFeatures)) throw new PaymentHostError('invalid_request');
  const origin = paymentOrigin(hostOrigin);
  if (typeof window === 'undefined' || window.parent === window || window.origin === 'null' ||
      origin === paymentOrigin(window.location.origin)) throw new PaymentHostError('invalid_request');
  const host = window.parent;
  const helloFields = { protocol: PAYMENT_PROTOCOL, nonce: crypto.randomUUID(), messageId: crypto.randomUUID(), type: 'request', method: 'connect' } as const;
  const connect: PaymentRequestFrame = requiredFeatures === undefined
    ? { ...helloFields, version: 1 } : { ...helloFields, version: 2, requiredFeatures: privateSwapFeatures };
  const base = { protocol: PAYMENT_PROTOCOL, version: connect.version, nonce: connect.nonce } as const;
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
    if (closed || event.source !== host || event.origin !== origin || (base.version === 2 && !event.isTrusted)) return;
    const reply = readPaymentResponse(event.data);
    if (!reply || reply.version !== base.version || reply.nonce !== base.nonce) return;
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
  async function query(method: PendingPayment['method'], requestId: string, transaction?: unknown): Promise<PaymentRequestStatus> {
    if (closed) throw new PaymentHostError('disconnected');
    if (!isPaymentRequestId(requestId)) throw new PaymentHostError('invalid_request');
    const messageId = crypto.randomUUID();
    const fields = { ...base, messageId, type: 'request' as const, requestId };
    let message: PaymentRequestFrame;
    if (method === 'getPaymentStatus') {
      message = { ...fields, method };
    } else {
      if (method === 'requestSwapFill' && base.version !== 2) throw new PaymentHostError('unsupported_feature');
      let copy;
      try { copy = method === 'requestSwapFill' ? copyPrivateSwap(transaction) : copyPublicPayment(transaction); }
      catch { throw new PaymentHostError('invalid_request'); }
      if (!copy) throw new PaymentHostError('invalid_request');
      // Reading an app's transaction can run its getters, including one which closes the grant.
      if (closed) throw new PaymentHostError('disconnected');
      message = method === 'requestSwapFill' ? { ...fields, version: 2, method, transaction: copy } : { ...fields, method, transaction: copy };
    }
    return new Promise((resolve, reject) => {
      const timer = window.setTimeout(() => {
        pending.delete(messageId);
        // A payment may have reached the host. A status check needs an actual reply from it.
        if (method === 'getPaymentStatus') reject(new PaymentHostError('unavailable'));
        else resolve({ status: 'unknown' });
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
  const connection: PaymentHostConnection = { address: selected.address, network: selected.network,
    requestPayment: (id, transaction) => query('requestPayment', id, transaction),
    getPaymentStatus: id => query('getPaymentStatus', id), close };
  return base.version === 1 ? Object.freeze(connection) : Object.freeze({ ...connection, features: privateSwapFeatures,
    requestSwapFill: (id: string, transaction: unknown) => query('requestSwapFill', id, transaction) });
}
