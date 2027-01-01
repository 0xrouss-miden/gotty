import { networkScope, recordScope, type MidenNetworkName, type SavedNetwork } from '../miden/deployment.ts';
import { createReadDeadline, pollUntil, whileActive } from '../lifetime.ts';
import { readAssetsFromHost } from './assets.ts';
import { accountIdHex } from './account-id.ts';
import { privatePaymentDigest } from './delivery-digest.ts';
import {
  paymentProtocol, PAYMENT_REQUEST_TIMEOUT, PaymentHostError, bothPrivateFeatures, canonicalFeatures, featureOrder, fungibleAssetFeatures, isPaymentRequestId, isWordId,
  paymentOrigin, privateClaimFeatures, privateSendFeatures, privateSwapFeatures, publicOutputFeatures, readPaymentResponse,
  type FungibleBalance, type PaymentAccount, type PaymentFeature, type PaymentRequestFrame, type PaymentRequestStatus,
  type PrivateAckResult, type PrivateFileResult, type PublicPaymentOutput, type PublicOutputResult, type RequestedFeatures,
} from './protocol.ts';
import { copyPrivatePayment, copyPublicPayment } from './payment.ts';
import { copyPrivateConsume } from './swap.ts';

export { PaymentHostError } from './protocol.ts';
export type { PaymentErrorCode, PaymentRequestStatus, PublicPaymentOutput } from './protocol.ts';

/** Wait on a saved invoice. The only callback is a read of the original request ID. */
export function waitForPaymentStatus(getStatus: (id: string) => Promise<PaymentRequestStatus>, requestId: string,
  { signal, intervalMs = 3_000, timeoutMs = 90_000 }: { signal: AbortSignal; intervalMs?: number; timeoutMs?: number }): Promise<PaymentRequestStatus> {
  if (!isPaymentRequestId(requestId)) return Promise.reject(new PaymentHostError('invalid_request'));
  return pollUntil(async () => {
    try {
      const result = await getStatus(requestId);
      if (result.status === 'included' || result.status === 'denied' || result.status === 'expired' || result.status === 'replaced') return result;
    } catch (error) {
      if (!(error instanceof PaymentHostError && error.code === 'busy')) throw error;
    }
  }, signal, intervalMs, timeoutMs);
}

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
export type PersistPrivatePayment = (file: SavedNetwork & Readonly<{ noteId: string; bytes: Uint8Array }>, signal: AbortSignal) => void | Promise<void>;
type SendMethod = {
  /** Canonical recipient ID echoed by the host when requested at connect. */
  readonly expectedRecipientId?: string;
  requestPrivatePayment(requestId: string, transaction: unknown): Promise<PaymentRequestStatus>;
  receivePrivatePayment(requestId: string, persistOriginal: PersistPrivatePayment): Promise<PrivatePaymentDeliveryStatus>;
};
type PublicOutputMethod = {
  /** Read the verified public P2ID for this exact saved invoice. The returned bytes serialize one Miden Note. */
  getPublicPaymentOutput(requestId: string, txId: string, transaction: unknown, signal?: AbortSignal): Promise<PublicPaymentOutput | null>;
};
// A reverse-order request exposes the same frozen features tuple and methods as its canonical order.
type CanonicalFeatures<F extends RequestedFeatures, T extends readonly PaymentFeature[] = typeof featureOrder> =
  T extends readonly [infer First extends PaymentFeature, ...infer Rest extends PaymentFeature[]]
    ? First extends F[number] ? readonly [First, ...CanonicalFeatures<F, Rest>] : CanonicalFeatures<F, Rest> : readonly [];
type GrantedConnection<F extends RequestedFeatures> = F extends RequestedFeatures ? PaymentHostConnection & Readonly<{ features: CanonicalFeatures<F> }> &
  ('privateSwapFill' extends F[number] ? SwapMethod : unknown) & ('privateP2idClaim' extends F[number] ? ClaimMethod : unknown) &
  ('fungibleAssets' extends F[number] ? { requestAssets(): Promise<FungibleBalance[]> } : unknown) &
  ('privateP2idSend' extends F[number] ? SendMethod : unknown) & ('publicPaymentOutput' extends F[number] ? PublicOutputMethod : unknown) : never;
export type FungibleAssetHostConnection = GrantedConnection<typeof fungibleAssetFeatures>;
export type PublicPaymentOutputHostConnection = GrantedConnection<typeof publicOutputFeatures>;
export type SwapPaymentHostConnection = GrantedConnection<typeof privateSwapFeatures>;
export type PrivateClaimHostConnection = GrantedConnection<typeof privateClaimFeatures>;
export type PrivatePaymentHostConnection = GrantedConnection<typeof bothPrivateFeatures>;
export type PrivateSendHostConnection = GrantedConnection<typeof privateSendFeatures>;

type OrderFrame = Exclude<Extract<PaymentRequestFrame, { requestId: string }>, { method: 'cancelPublicPaymentOutput' }>;
type OutputFrame = Extract<OrderFrame, { method: 'getPublicPaymentOutput' }>;
type FileFrame = Extract<OrderFrame, { method: 'getPrivatePaymentFile' }>;
type AckFrame = Extract<OrderFrame, { method: 'ackPrivatePaymentFile' }>;
type PaymentFrame = Exclude<OrderFrame, FileFrame | AckFrame | OutputFrame>;
type OrderResult = PaymentRequestStatus | PrivateFileResult | PrivateAckResult | PublicOutputResult;
type PendingPayment = {
  method: OrderFrame['method'];
  requestId: string;
  timer?: number;
  checkDeadline?: () => void;
  expectedTxId?: string;
  detach?: () => void;
  resolve(result: OrderResult): void;
  reject(error: unknown): void;
};
type HostOptions = { hostOrigin: string; network?: MidenNetworkName; signal: AbortSignal };

/** Call from the merchant's iframe after the user chooses to connect to its payment host. */
export function connectPaymentHost(options: HostOptions & { requiredFeatures?: undefined; expectedRecipientId?: never }): Promise<ConnectedPaymentHost>;
/** A requested recipient is available in canonical hex only after the host confirms its private-send permission for it. */
export function connectPaymentHost<const F extends RequestedFeatures>(options: HostOptions & { requiredFeatures: F;
  expectedRecipientId: 'privateP2idSend' extends F[number] ? string : never }): Promise<ConnectedPaymentHost<GrantedConnection<F>> & { readonly expectedRecipientId: string }>;
/** Additional methods become available only after the host grants the complete requested set. */
export function connectPaymentHost<const F extends RequestedFeatures>(options: HostOptions & { requiredFeatures: F;
  expectedRecipientId?: 'privateP2idSend' extends F[number] ? string : never }): Promise<ConnectedPaymentHost<GrantedConnection<F>>>;
export async function connectPaymentHost({ hostOrigin, network = 'testnet', signal, requiredFeatures, expectedRecipientId }: HostOptions & {
  requiredFeatures?: RequestedFeatures; expectedRecipientId?: string;
}): Promise<ConnectedPaymentHost> {
  signal.throwIfAborted();
  const protocol = paymentProtocol(network);
  const scope = networkScope(network);
  const features = canonicalFeatures(requiredFeatures);
  if (requiredFeatures !== undefined && !features) throw new PaymentHostError('invalid_request');
  let pin: string | undefined;
  if (expectedRecipientId !== undefined) {
    if (!features?.some(feature => feature === 'privateP2idSend')) throw new PaymentHostError('invalid_request');
    pin = accountIdHex(expectedRecipientId, network);
  }
  const origin = paymentOrigin(hostOrigin);
  if (typeof window === 'undefined' || window.parent === window || window.origin === 'null' ||
      origin === paymentOrigin(window.location.origin)) throw new PaymentHostError('invalid_request');
  const host = window.parent;
  const helloFields = { protocol, nonce: crypto.randomUUID(), messageId: crypto.randomUUID(), type: 'request', method: 'connect' } as const;
  const connect: PaymentRequestFrame = features
    ? { ...helloFields, version: 2, requiredFeatures: features, ...(pin !== undefined && { expectedRecipientId: pin }) } : { ...helloFields, version: 1 };
  const base = { protocol, version: connect.version, nonce: connect.nonce } as const;
  const granted: readonly PaymentFeature[] = features ?? [];
  const lifetime = new AbortController();
  const pending = new Map<string, PendingPayment>();
  let closed = false, connected = false;
  let accept!: (account: PaymentAccount) => void, decline!: (reason: unknown) => void;
  const account = new Promise<PaymentAccount>((resolve, reject) => { accept = resolve; decline = reject; });

  function clearHandshake() {
    window.clearInterval(retry);
    window.clearTimeout(timeout);
  }
  function finish(messageId: string, item: PendingPayment) {
    pending.delete(messageId);
    if (item.timer !== undefined) window.clearTimeout(item.timer);
    item.detach?.();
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
    if (closed || event.source !== host || event.origin !== origin || ((base.version === 2 || network === 'mainnet') && !event.isTrusted)) return;
    const data = event.data;
    if (data?.protocol !== protocol) return;
    if (!connected && data?.method === 'connect' && data.nonce === base.nonce && data.messageId === connect.messageId &&
        data.type === 'result' && (data.result?.network !== network || data.result?.genesisCommitment !== scope.genesisCommitment)) {
      stop(true, new PaymentHostError('invalid_request'));
      return;
    }
    // A correlated reply with a missing or noncanonical recipient ends this handshake, even if its body is malformed.
    if (!connected && base.version === 2 && data.version === 2 &&
        data.nonce === connect.nonce && data.messageId === connect.messageId && data.type === 'result' &&
        data.method === 'connect' && data.result?.expectedRecipientId !== pin) {
      stop(true, new PaymentHostError('unsupported_feature'));
      return;
    }
    const reply = readPaymentResponse(data);
    if (!reply || reply.protocol !== protocol || reply.version !== base.version || reply.nonce !== base.nonce) return;
    if (reply.type === 'event') { stop(false, new PaymentHostError('disconnected')); return; }
    if (reply.method === 'connect') {
      if (connected || reply.messageId !== connect.messageId) return;
      if (reply.type === 'error') { stop(false, new PaymentHostError(reply.code)); return; }
      if (reply.version === 2 && canonicalFeatures(reply.result.features) !== features) return;
      clearHandshake();
      connected = true;
      accept(reply.result);
      return;
    }
    const item = pending.get(reply.messageId);
    if (!item || reply.method !== item.method || reply.requestId !== item.requestId) return;
    // A reply task may run before the queued timer after this document resumes.
    try { item.checkDeadline?.(); } catch { return; }
    if (reply.type === 'result' && reply.method === 'getPublicPaymentOutput' && reply.result && reply.result.txId !== item.expectedTxId) return;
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
  function exchange(message: OutputFrame, caller: AbortSignal, checkDeadline: () => void): Promise<PublicOutputResult>;
  function exchange(message: OrderFrame, caller?: AbortSignal, checkDeadline?: () => void): Promise<OrderResult> {
    caller?.throwIfAborted();
    checkDeadline?.();
    if (closed) throw new PaymentHostError('disconnected');
    const { messageId, method, requestId } = message;
    return new Promise((resolve, reject) => {
      function cancelRead(reason: unknown) {
        finish(messageId, item);
        if (!closed && message.method === 'getPublicPaymentOutput') {
          const cancellation: PaymentRequestFrame = { ...base, version: 2, type: 'request', method: 'cancelPublicPaymentOutput',
            messageId, requestId, txId: message.txId };
          try { host.postMessage(cancellation, origin); } catch { /* The host may have already closed. */ }
        }
        reject(reason);
      }
      const abort = () => cancelRead(caller?.reason);
      const item: PendingPayment = { method, requestId, resolve, reject, checkDeadline };
      if (message.method === 'getPublicPaymentOutput') item.expectedTxId = message.txId;
      else item.timer = window.setTimeout(() => {
        finish(messageId, item);
        if (method === 'getPaymentStatus') reject(new PaymentHostError('unavailable'));
        else if (method === 'getPrivatePaymentFile' || method === 'ackPrivatePaymentFile') resolve({ state: 'unavailable' });
        else resolve({ status: 'unknown' });
      }, PAYMENT_REQUEST_TIMEOUT);
      pending.set(messageId, item);
      if (caller) {
        item.detach = () => caller.removeEventListener('abort', abort);
        caller.addEventListener('abort', abort, { once: true });
      }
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
      if (method === 'requestPayment') copy = copyPublicPayment(transaction, network);
      else if (method === 'requestPrivatePayment') copy = copyPrivatePayment(transaction, network);
      else copy = copyPrivateConsume(transaction, network);
    } catch { throw new PaymentHostError('invalid_request'); }
    if (!copy) throw new PaymentHostError('invalid_request');
    // A transaction getter can close the grant. exchange checks it again immediately before posting.
    return exchange(method === 'requestPayment' ? { ...fields, method, transaction: copy } : { ...fields, version: 2, method, transaction: copy });
  }
  let assetSequence = 0;
  let readingAssets = false;
  async function requestAssets(): Promise<FungibleBalance[]> {
    lifetime.signal.throwIfAborted();
    if (readingAssets) throw new PaymentHostError('busy');
    readingAssets = true;
    try {
      return await readAssetsFromHost({ ...base, version: 2, type: 'request', method: 'requestAssets', messageId: crypto.randomUUID(),
        sequence: ++assetSequence }, host, origin, lifetime.signal);
    } finally { readingAssets = false; }
  }
  async function getPublicPaymentOutput(requestId: string, txId: string, transaction: unknown, caller?: AbortSignal): Promise<PublicPaymentOutput | null> {
    caller?.throwIfAborted();
    const fields = order(requestId);
    if (!granted.includes('publicPaymentOutput')) throw new PaymentHostError('unsupported_feature');
    if (typeof txId !== 'string' || txId.length !== 66) throw new PaymentHostError('invalid_request');
    const hash = txId.toLowerCase();
    if (!isWordId(hash)) throw new PaymentHostError('invalid_request');
    const deadline = createReadDeadline(PAYMENT_REQUEST_TIMEOUT, new PaymentHostError('unavailable'));
    const signal = caller ? AbortSignal.any([deadline.signal, caller]) : deadline.signal;
    function checkRead() {
      lifetime.signal.throwIfAborted();
      signal.throwIfAborted();
      deadline.check();
    }
    try {
      let copy;
      try { copy = copyPublicPayment(transaction, network); } catch { throw new PaymentHostError('invalid_request'); }
      checkRead();
      if (!copy) throw new PaymentHostError('invalid_request');
      const result = await exchange({ ...fields, version: 2, method: 'getPublicPaymentOutput', txId: hash, transaction: copy }, signal, checkRead);
      checkRead();
      if (!result) return null;
      const { noteId, block, noteBytes } = result;
      const bytes = Uint8Array.from(atob(noteBytes), c => c.charCodeAt(0));
      checkRead();
      return { ...recordScope(network), txId: result.txId, block, noteId, bytes };
    } catch (error) {
      checkRead();
      throw error;
    } finally { deadline.clear(); }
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
    await whileActive(lifetime.signal, () => persistOriginal({ ...recordScope(network), noteId: file.noteId, bytes }, lifetime.signal));
    return exchange({ ...order(requestId), version: 2, method: 'ackPrivatePaymentFile', noteId: file.noteId, digest });
  }

  window.addEventListener('message', receive);
  window.addEventListener('pagehide', close);
  signal.addEventListener('abort', aborted, { once: true });
  // An explicit grant can be attached after the iframe loads. Only this idempotent handshake is retransmitted.
  const retry = window.setInterval(hello, 500);
  const timeout = window.setTimeout(() => stop(true, new PaymentHostError('unavailable')), 8_000);
  hello();
  const selected = await account;
  signal.throwIfAborted();
  if (closed) throw new PaymentHostError('disconnected');
  const connection: ConnectedPaymentHost = { address: selected.address, ...scope, signal: lifetime.signal,
    requestPayment: (id, transaction) => query('requestPayment', id, transaction),
    getPaymentStatus: id => query('getPaymentStatus', id), close };
  if (!features) return Object.freeze(connection);
  return Object.freeze({ ...connection, features, ...(pin !== undefined && { expectedRecipientId: pin }),
    ...(granted.includes('publicPaymentOutput') && { getPublicPaymentOutput }),
    ...(granted.includes('fungibleAssets') && { requestAssets }),
    ...(granted.includes('privateSwapFill') && { requestSwapFill: (id: string, tx: unknown) => query('requestSwapFill', id, tx) }),
    ...(granted.includes('privateP2idClaim') && { requestPrivateClaim: (id: string, tx: unknown) => query('requestPrivateClaim', id, tx) }),
    ...(granted.includes('privateP2idSend') && { requestPrivatePayment: (id: string, tx: unknown) => query('requestPrivatePayment', id, tx), receivePrivatePayment }),
  });
}
