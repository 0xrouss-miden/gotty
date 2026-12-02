export const PAYMENT_PROTOCOL = 'gotty:payment';

export type PaymentAccount = Readonly<{ address: string; network: 'testnet' }>;
export const privateSwapFeatures = Object.freeze(['privateSwapFill'] as const);
export const privateClaimFeatures = Object.freeze(['privateP2idClaim'] as const);
export const bothPrivateFeatures = Object.freeze(['privateSwapFill', 'privateP2idClaim'] as const);
export type PrivateFeatures = typeof privateSwapFeatures | typeof privateClaimFeatures | typeof bothPrivateFeatures;
export type BothRequestedFeatures = typeof bothPrivateFeatures | readonly ['privateP2idClaim', 'privateSwapFill'];
export type RequestedFeatures = PrivateFeatures | BothRequestedFeatures;
type PrivateAccount = PaymentAccount & Readonly<{ features: RequestedFeatures }>;
export type SwapPaymentAccount = PaymentAccount & Readonly<{ features: typeof privateSwapFeatures }>;
export type PaymentRequestStatus =
  | { status: 'pending' | 'unknown' | 'denied' | 'expired' | 'replaced' | 'confirmed' }
  | { status: 'included'; txId: string; block: number };
type PublicErrorCode = 'denied' | 'invalid_request' | 'conflict' | 'busy' | 'unavailable' | 'disconnected';
type GrantErrorCode = PublicErrorCode | 'unsupported_feature';
export type PaymentErrorCode = GrantErrorCode | 'note_unavailable';

type Version = 1 | 2;
type Header<V extends Version = Version> = { protocol: typeof PAYMENT_PROTOCOL; version: V; nonce: string; messageId: string };
type PublicRequest =
  | { method: 'disconnect' }
  | { method: 'getPaymentStatus'; requestId: string }
  | { method: 'requestPayment'; requestId: string; transaction: unknown };
type PrivateMethod = 'requestSwapFill' | 'requestPrivateClaim';
type PrivateRequest = { requestId: string; transaction: unknown } & ({ method: 'requestSwapFill' } | { method: 'requestPrivateClaim' });
export type PaymentRequestFrame = { type: 'request' } & (
  | Header<1> & (PublicRequest | { method: 'connect' })
  | Header<2> & (PublicRequest | PrivateRequest | { method: 'connect'; requiredFeatures: RequestedFeatures })
);
type PublicMethod = 'requestPayment' | 'getPaymentStatus';
type Response<A, M extends string, E extends PaymentErrorCode> =
  | { type: 'result'; method: 'connect'; result: A }
  | { type: 'result'; result: PaymentRequestStatus; method: M; requestId: string }
  | ({ type: 'error'; code: E } & ({ method: 'connect' } | { method: M; requestId: string }))
  | { type: 'event'; method: 'disconnect' };
export type PaymentResponseFrame =
  | Header<1> & Response<PaymentAccount, PublicMethod, PublicErrorCode>
  | Header<2> & (Response<PrivateAccount, PublicMethod | PrivateMethod, GrantErrorCode>
    | { type: 'error'; method: 'requestPrivateClaim'; requestId: string; code: 'note_unavailable' });

export class PaymentHostError extends Error {
  readonly code: PaymentErrorCode;
  constructor(code: PaymentErrorCode) {
    super({
      denied: 'The payment host declined the request.', invalid_request: 'The payment request is invalid.',
      conflict: 'This request ID already belongs to a different payment.', busy: 'The payment host is busy.',
      unavailable: 'The payment host is unavailable.', disconnected: 'The payment connection has ended.',
      unsupported_feature: 'The payment host did not grant the requested feature.',
      note_unavailable: 'This private note is unavailable to claim.',
    }[code]);
    this.name = 'PaymentHostError';
    this.code = code;
  }
}

/** Canonical targetOrigin for a browser window. HTTP is available for loopback development. */
export function paymentOrigin(input: string): string {
  if (typeof input !== 'string' || input !== input.trim() || !/^https?:\/\/[^/?#@*\\\s]+\/?$/i.test(input)) throw new PaymentHostError('invalid_request');
  let url: URL;
  try { url = new URL(input); } catch { throw new PaymentHostError('invalid_request'); }
  const loopback = url.hostname === 'localhost' || url.hostname.endsWith('.localhost') || url.hostname === '[::1]' ||
    /^127(?:\.[0-9]{1,3}){3}$/.test(url.hostname);
  if (url.protocol !== 'https:' && !loopback) throw new PaymentHostError('invalid_request');
  return url.origin;
}

export function isPaymentRequestId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128 && !/[^a-zA-Z0-9._:-]/.test(value);
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const common = ['protocol', 'version', 'nonce', 'messageId', 'type', 'method'];
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
function exact(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value);
  return actual.length === keys.length && actual.every(key => keys.includes(key));
}
function hasHeader(value: unknown): value is Record<string, unknown> & Header {
  return isRecord(value) && value.protocol === PAYMENT_PROTOCOL && (value.version === 1 || value.version === 2) &&
    typeof value.nonce === 'string' && value.nonce.length === 36 && uuid.test(value.nonce) &&
    typeof value.messageId === 'string' && value.messageId.length === 36 && uuid.test(value.messageId);
}
/** Snapshot exactly the requested capabilities. Both-feature grants have the same order on every connection. */
export function privateFeatures(value: unknown): PrivateFeatures | undefined {
  if (!Array.isArray(value) || value.length < 1 || value.length > 2) return;
  const keys = Object.keys(value);
  if (keys.length !== value.length || keys[0] !== '0') return;
  const first: unknown = value[0];
  if (keys.length === 1) {
    if (first === 'privateSwapFill') return privateSwapFeatures;
    if (first === 'privateP2idClaim') return privateClaimFeatures;
  } else if (keys.length === 2 && keys[1] === '1') {
    const second: unknown = value[1];
    if ((first === 'privateSwapFill' && second === 'privateP2idClaim') ||
        (first === 'privateP2idClaim' && second === 'privateSwapFill')) return bothPrivateFeatures;
  }
}
function isAccount(value: unknown, version: Version): value is PaymentAccount {
  return isRecord(value) && (version === 1 ? exact(value, ['address', 'network'])
    : exact(value, ['address', 'network', 'features']) && !!privateFeatures(value.features)) && value.network === 'testnet' &&
    typeof value.address === 'string' && value.address.length <= 160 && value.address === value.address.trim() &&
    /^(?:mtst1[023456789acdefghjklmnpqrstuvwxyz]+|0x[0-9a-f]{30})$/.test(value.address);
}
function isStatus(value: unknown): value is PaymentRequestStatus {
  if (!isRecord(value)) return false;
  if (value.status === 'included') {
    return exact(value, ['status', 'txId', 'block']) && typeof value.txId === 'string' && value.txId.length === 66 && /^0x[0-9a-f]{64}$/i.test(value.txId) &&
      typeof value.block === 'number' && Number.isInteger(value.block) && value.block >= 0 && value.block <= 0xffffffff;
  }
  return exact(value, ['status']) && typeof value.status === 'string' &&
    ['pending', 'unknown', 'denied', 'expired', 'replaced', 'confirmed'].includes(value.status);
}
function isErrorCode(value: unknown, version: Version, method: unknown): value is PaymentErrorCode {
  return typeof value === 'string' && (['denied', 'invalid_request', 'conflict', 'busy', 'unavailable', 'disconnected'].includes(value) ||
    (version === 2 && (value === 'unsupported_feature' || (value === 'note_unavailable' && method === 'requestPrivateClaim'))));
}

/** The host validates the embedded Miden transaction before it opens a payment review. */
export function readPaymentRequest(value: unknown): PaymentRequestFrame | undefined {
  if (!hasHeader(value) || value.type !== 'request') return;
  switch (value.method) {
    case 'connect':
      if (value.version === 2) {
        if (exact(value, [...common, 'requiredFeatures']) && privateFeatures(value.requiredFeatures)) return value as PaymentRequestFrame;
        break;
      }
      if (exact(value, common)) return value as PaymentRequestFrame;
      break;
    case 'disconnect':
      if (exact(value, common)) return value as PaymentRequestFrame;
      break;
    case 'getPaymentStatus':
      if (isPaymentRequestId(value.requestId) && exact(value, [...common, 'requestId'])) return value as PaymentRequestFrame;
      break;
    case 'requestPayment':
    case 'requestSwapFill':
    case 'requestPrivateClaim':
      if (value.method !== 'requestPayment' && value.version !== 2) break;
      if (isPaymentRequestId(value.requestId) && exact(value, [...common, 'requestId', 'transaction'])) return value as PaymentRequestFrame;
  }
}

export function readPaymentResponse(value: unknown): PaymentResponseFrame | undefined {
  if (!hasHeader(value)) return;
  if (value.type === 'event') {
    if (value.method === 'disconnect' && exact(value, common)) return value as PaymentResponseFrame;
    return;
  }
  const payment = value.method === 'requestPayment' || value.method === 'getPaymentStatus' ||
    (value.version === 2 && (value.method === 'requestSwapFill' || value.method === 'requestPrivateClaim'));
  if (payment ? !isPaymentRequestId(value.requestId) : value.method !== 'connect') return;
  const keys = payment ? [...common, 'requestId'] : common;
  if (value.type === 'error' && exact(value, [...keys, 'code']) && isErrorCode(value.code, value.version, value.method)) return value as PaymentResponseFrame;
  if (value.type === 'result' && exact(value, [...keys, 'result']) && (payment ? isStatus(value.result) : isAccount(value.result, value.version))) {
    return value as PaymentResponseFrame;
  }
}

function header<V extends Version>(nonce: string, messageId: string, version: V): Header<V> {
  return { protocol: PAYMENT_PROTOCOL, version, nonce, messageId };
}

/** Construct the public response explicitly so neither the payment payload nor host state can be echoed back. */
export function paymentReply(frame: PaymentRequestFrame, result: PaymentAccount | PrivateAccount | PaymentRequestStatus): PaymentResponseFrame {
  const base = header(frame.nonce, frame.messageId, frame.version);
  if (frame.method === 'connect' && isAccount(result, frame.version)) {
    const account = { address: result.address, network: 'testnet' } as const;
    if (frame.version === 1) return { ...base, version: 1, type: 'result', method: 'connect', result: account };
    const features = privateFeatures(frame.requiredFeatures);
    if (features && 'features' in result && privateFeatures(result.features) === features) {
      return { ...base, version: 2, type: 'result', method: 'connect', result: { ...account, features } };
    }
  }
  if ('requestId' in frame && isStatus(result)) {
    const status: PaymentRequestStatus = result.status === 'included'
      ? { status: result.status, txId: result.txId, block: result.block } : { status: result.status };
    const reply = { ...base, type: 'result', requestId: frame.requestId, result: status } as const;
    return frame.method === 'requestSwapFill' || frame.method === 'requestPrivateClaim'
      ? { ...reply, version: 2, method: frame.method } : { ...reply, method: frame.method };
  }
  throw new PaymentHostError('invalid_request');
}

export function paymentError(frame: PaymentRequestFrame, code: PaymentErrorCode): PaymentResponseFrame {
  const base = header(frame.nonce, frame.messageId, frame.version);
  if (!isErrorCode(code, frame.version, frame.method)) throw new PaymentHostError('invalid_request');
  if (code === 'note_unavailable') {
    if (frame.method !== 'requestPrivateClaim') throw new PaymentHostError('invalid_request');
    return { ...base, version: 2, type: 'error', method: frame.method, requestId: frame.requestId, code };
  }
  if (frame.method === 'connect') {
    if (code === 'unsupported_feature') return { ...base, version: 2, type: 'error', method: 'connect', code };
    return { ...base, type: 'error', method: 'connect', code };
  }
  if ('requestId' in frame) {
    const reply = { ...base, type: 'error', requestId: frame.requestId } as const;
    return frame.method === 'requestSwapFill' || frame.method === 'requestPrivateClaim' || code === 'unsupported_feature'
      ? { ...reply, version: 2, method: frame.method, code } : { ...reply, method: frame.method, code };
  }
  throw new PaymentHostError('invalid_request');
}

export function paymentDisconnect(nonce: string, version: Version = 1): PaymentResponseFrame {
  return { ...header(nonce, crypto.randomUUID(), version), type: 'event', method: 'disconnect' };
}
