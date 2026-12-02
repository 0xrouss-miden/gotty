import {
  PAYMENT_PROTOCOL, PaymentHostError, bothPrivateFeatures, isPaymentRequestId, paymentOrigin, privateClaimFeatures,
  privateFeatures, privateSwapFeatures, readPaymentResponse, type PaymentAccount, type PaymentRequestFrame, type PaymentRequestStatus, type RequestedFeatures,
} from './protocol.ts';
import { copyPublicPayment } from './payment.ts';
import { copyPrivateConsume } from './swap.ts';

export { PaymentHostError } from './protocol.ts';
export type { PaymentErrorCode, PaymentRequestStatus } from './protocol.ts';

export type PaymentHostConnection = PaymentAccount & {
  requestPayment(requestId: string, transaction: unknown): Promise<PaymentRequestStatus>;
  getPaymentStatus(requestId: string): Promise<PaymentRequestStatus>;
  close(): void;
};
type SwapMethod = {
  requestSwapFill(requestId: string, transaction: unknown): Promise<PaymentRequestStatus>;
};
type ClaimMethod = {
  requestPrivateClaim(requestId: string, transaction: unknown): Promise<PaymentRequestStatus>;
};
export type SwapPaymentHostConnection = PaymentHostConnection & Readonly<{ features: typeof privateSwapFeatures }> & SwapMethod;
export type PrivateClaimHostConnection = PaymentHostConnection & Readonly<{ features: typeof privateClaimFeatures }> & ClaimMethod;
export type PrivatePaymentHostConnection = PaymentHostConnection & Readonly<{ features: typeof bothPrivateFeatures }> & SwapMethod & ClaimMethod;
type GrantedConnection<F extends RequestedFeatures> = F extends typeof privateSwapFeatures ? SwapPaymentHostConnection
  : F extends typeof privateClaimFeatures ? PrivateClaimHostConnection : PrivatePaymentHostConnection;

type PendingPayment = {
  method: 'requestPayment' | 'getPaymentStatus' | 'requestSwapFill' | 'requestPrivateClaim';
  requestId: string;
  timer: number;
  resolve(status: PaymentRequestStatus): void;
  reject(error: unknown): void;
};
type HostOptions = { hostOrigin: string; signal: AbortSignal };

/** Call from the merchant's iframe after the user chooses to connect to its payment host. */
export function connectPaymentHost(options: HostOptions & { requiredFeatures?: undefined }): Promise<PaymentHostConnection>;
/** The private methods become available only after the host grants the complete requested set. */
export function connectPaymentHost<const F extends RequestedFeatures>(options: HostOptions & { requiredFeatures: F }): Promise<GrantedConnection<F>>;
export async function connectPaymentHost({ hostOrigin, signal, requiredFeatures }: HostOptions & {
  requiredFeatures?: RequestedFeatures;
}): Promise<PaymentHostConnection> {
  signal.throwIfAborted();
  const features = privateFeatures(requiredFeatures);
  if (requiredFeatures !== undefined && !features) throw new PaymentHostError('invalid_request');
  const origin = paymentOrigin(hostOrigin);
  if (typeof window === 'undefined' || window.parent === window || window.origin === 'null' ||
      origin === paymentOrigin(window.location.origin)) throw new PaymentHostError('invalid_request');
  const host = window.parent;
  const helloFields = { protocol: PAYMENT_PROTOCOL, nonce: crypto.randomUUID(), messageId: crypto.randomUUID(), type: 'request', method: 'connect' } as const;
  const connect: PaymentRequestFrame = features
    ? { ...helloFields, version: 2, requiredFeatures: features } : { ...helloFields, version: 1 };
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
      if (reply.version === 2 && privateFeatures(reply.result.features) !== features) return;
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
      if ((method === 'requestSwapFill' && features !== privateSwapFeatures && features !== bothPrivateFeatures) ||
          (method === 'requestPrivateClaim' && features !== privateClaimFeatures && features !== bothPrivateFeatures)) {
        throw new PaymentHostError('unsupported_feature');
      }
      let copy;
      try { copy = method === 'requestPayment' ? copyPublicPayment(transaction) : copyPrivateConsume(transaction); }
      catch { throw new PaymentHostError('invalid_request'); }
      if (!copy) throw new PaymentHostError('invalid_request');
      // Reading an app's transaction can run its getters, including one which closes the grant.
      if (closed) throw new PaymentHostError('disconnected');
      message = method === 'requestPayment' ? { ...fields, method, transaction: copy } : { ...fields, version: 2, method, transaction: copy };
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
  if (!features) return Object.freeze(connection);
  return Object.freeze({ ...connection, features,
    ...(features !== privateClaimFeatures && { requestSwapFill: (id: string, tx: unknown) => query('requestSwapFill', id, tx) }),
    ...(features !== privateSwapFeatures && { requestPrivateClaim: (id: string, tx: unknown) => query('requestPrivateClaim', id, tx) }),
  });
}
