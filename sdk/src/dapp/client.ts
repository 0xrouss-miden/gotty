import { whileActive } from '../lifetime.ts';
import { privatePaymentDigest } from './delivery-digest.ts';
import {
  PAYMENT_PROTOCOL, PaymentHostError, bothPrivateFeatures, isPaymentRequestId, paymentOrigin, privateClaimFeatures,
  privateFeatures, privateSendFeatures, privateSwapFeatures, readPaymentResponse, type PaymentAccount, type PaymentRequestFrame,
  type PaymentRequestStatus, type PrivateAckResult, type PrivateFeature, type PrivateFeatures, type PrivateFileResult, type RequestedFeatures,
} from './protocol.ts';
import { copyPrivatePayment, copyPublicPayment } from './payment.ts';
import { copyPrivateConsume } from './swap.ts';

export { PaymentHostError } from './protocol.ts';
export type { PaymentErrorCode, PaymentRequestStatus } from './protocol.ts';

export type PaymentHostConnection = PaymentAccount & {
  requestPayment(requestId: string, transaction: unknown): Promise<PaymentRequestStatus>;
  getPaymentStatus(requestId: string): Promise<PaymentRequestStatus>;
  close(): void;
};
/** The signal aborts when the host revokes this connection, the caller closes it, or the document leaves. */
export type ConnectedPaymentHost<C extends PaymentHostConnection = PaymentHostConnection> = C & { readonly signal: AbortSignal };
type SwapMethod = {
  requestSwapFill(requestId: string, transaction: unknown): Promise<PaymentRequestStatus>;
};
type ClaimMethod = {
  requestPrivateClaim(requestId: string, transaction: unknown): Promise<PaymentRequestStatus>;
};
export type PrivatePaymentDeliveryStatus = { state: 'awaiting-funding' | 'unavailable' | 'acknowledged' };
/** Persist the original for this order before resolving. Repeated deliveries may contain the same note. */
export type PersistPrivatePayment = (file: Readonly<{ noteId: string; bytes: Uint8Array }>, signal: AbortSignal) => void | Promise<void>;
type SendMethod = {
  requestPrivatePayment(requestId: string, transaction: unknown): Promise<PaymentRequestStatus>;
  receivePrivatePayment(requestId: string, persistOriginal: PersistPrivatePayment): Promise<PrivatePaymentDeliveryStatus>;
};
// A reverse-order request exposes the same frozen features tuple and methods as its canonical order.
type CanonicalFeatures<F extends RequestedFeatures, C extends PrivateFeatures = PrivateFeatures> = C extends PrivateFeatures
  ? [C[number], C['length']] extends [F[number], F['length']] ? C : never : never;
type GrantedConnection<F extends RequestedFeatures> = F extends RequestedFeatures ? PaymentHostConnection & Readonly<{ features: CanonicalFeatures<F> }> &
  ('privateSwapFill' extends F[number] ? SwapMethod : {}) & ('privateP2idClaim' extends F[number] ? ClaimMethod : {}) &
  ('privateP2idSend' extends F[number] ? SendMethod : {}) : never;
export type SwapPaymentHostConnection = GrantedConnection<typeof privateSwapFeatures>;
export type PrivateClaimHostConnection = GrantedConnection<typeof privateClaimFeatures>;
export type PrivatePaymentHostConnection = GrantedConnection<typeof bothPrivateFeatures>;
export type PrivateSendHostConnection = GrantedConnection<typeof privateSendFeatures>;

type OrderFrame = Extract<PaymentRequestFrame, { requestId: string }>;
type FileFrame = Extract<OrderFrame, { method: 'getPrivatePaymentFile' }>;
type AckFrame = Extract<OrderFrame, { method: 'ackPrivatePaymentFile' }>;
type PaymentFrame = Exclude<OrderFrame, FileFrame | AckFrame>;
type OrderResult = PaymentRequestStatus | PrivateFileResult | PrivateAckResult;
type PendingPayment = {
  method: OrderFrame['method'];
  requestId: string;
  timer: number;
  resolve(result: OrderResult): void;
  reject(error: unknown): void;
};
type HostOptions = { hostOrigin: string; signal: AbortSignal };

/** Call from the merchant's iframe after the user chooses to connect to its payment host. */
export function connectPaymentHost(options: HostOptions & { requiredFeatures?: undefined }): Promise<ConnectedPaymentHost>;
/** The private methods become available only after the host grants the complete requested set. */
export function connectPaymentHost<const F extends RequestedFeatures>(options: HostOptions & { requiredFeatures: F }): Promise<ConnectedPaymentHost<GrantedConnection<F>>>;
export async function connectPaymentHost({ hostOrigin, signal, requiredFeatures }: HostOptions & {
  requiredFeatures?: RequestedFeatures;
}): Promise<ConnectedPaymentHost> {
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
  const granted: readonly PrivateFeature[] = features ?? [];
  const lifetime = new AbortController();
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
    lifetime.abort(reason);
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
  function exchange(message: PaymentFrame): Promise<PaymentRequestStatus>;
  function exchange(message: FileFrame): Promise<PrivateFileResult>;
  function exchange(message: AckFrame): Promise<PrivateAckResult>;
  function exchange(message: OrderFrame): Promise<OrderResult> {
    if (closed) throw new PaymentHostError('disconnected');
    const { messageId, method, requestId } = message;
    return new Promise((resolve, reject) => {
      const timer = window.setTimeout(() => {
        pending.delete(messageId);
        if (method === 'getPaymentStatus') reject(new PaymentHostError('unavailable'));
        else if (method === 'getPrivatePaymentFile' || method === 'ackPrivatePaymentFile') resolve({ state: 'unavailable' });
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
  function order(requestId: string) {
    if (closed) throw new PaymentHostError('disconnected');
    if (!isPaymentRequestId(requestId)) throw new PaymentHostError('invalid_request');
    return { ...base, messageId: crypto.randomUUID(), type: 'request' as const, requestId };
  }
  async function query(method: PaymentFrame['method'], requestId: string, transaction?: unknown): Promise<PaymentRequestStatus> {
    const fields = order(requestId);
    if (method === 'getPaymentStatus') return exchange({ ...fields, method });
    if ((method === 'requestSwapFill' && !granted.includes('privateSwapFill')) ||
        (method === 'requestPrivateClaim' && !granted.includes('privateP2idClaim')) ||
        (method === 'requestPrivatePayment' && !granted.includes('privateP2idSend'))) throw new PaymentHostError('unsupported_feature');
    let copy;
    try {
      if (method === 'requestPayment') copy = copyPublicPayment(transaction);
      else if (method === 'requestPrivatePayment') copy = copyPrivatePayment(transaction);
      else copy = copyPrivateConsume(transaction);
    } catch { throw new PaymentHostError('invalid_request'); }
    if (!copy) throw new PaymentHostError('invalid_request');
    // A transaction getter can close the grant. exchange checks it again immediately before posting.
    return exchange(method === 'requestPayment' ? { ...fields, method, transaction: copy } : { ...fields, version: 2, method, transaction: copy });
  }
  async function receivePrivatePayment(requestId: string, persistOriginal: PersistPrivatePayment): Promise<PrivatePaymentDeliveryStatus> {
    const fields = order(requestId);
    if (!granted.includes('privateP2idSend')) throw new PaymentHostError('unsupported_feature');
    if (typeof persistOriginal !== 'function') throw new PaymentHostError('invalid_request');
    const file = await exchange({ ...fields, version: 2, method: 'getPrivatePaymentFile' });
    lifetime.signal.throwIfAborted();
    if (file.state !== 'ready') return file;
    const bytes = Uint8Array.from(atob(file.noteBytes), character => character.charCodeAt(0));
    const digest = await privatePaymentDigest(bytes);
    await whileActive(lifetime.signal, () => persistOriginal({ noteId: file.noteId, bytes }, lifetime.signal));
    return exchange({ ...order(requestId), version: 2, method: 'ackPrivatePaymentFile', noteId: file.noteId, digest });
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
  const connection: ConnectedPaymentHost = { address: selected.address, network: selected.network, signal: lifetime.signal,
    requestPayment: (id, transaction) => query('requestPayment', id, transaction),
    getPaymentStatus: id => query('getPaymentStatus', id), close };
  if (!features) return Object.freeze(connection);
  return Object.freeze({ ...connection, features,
    ...(granted.includes('privateSwapFill') && { requestSwapFill: (id: string, tx: unknown) => query('requestSwapFill', id, tx) }),
    ...(granted.includes('privateP2idClaim') && { requestPrivateClaim: (id: string, tx: unknown) => query('requestPrivateClaim', id, tx) }),
    ...(granted.includes('privateP2idSend') && { requestPrivatePayment: (id: string, tx: unknown) => query('requestPrivatePayment', id, tx), receivePrivatePayment }),
  });
}
