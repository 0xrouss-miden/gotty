export const PAYMENT_PROTOCOL = 'gotty:payment';

export type PaymentAccount = Readonly<{ address: string; network: 'testnet' }>;
export type PaymentRequestStatus =
  | { status: 'pending' | 'unknown' | 'denied' | 'expired' | 'replaced' | 'confirmed' }
  | { status: 'included'; txId: string; block: number };
export type PaymentErrorCode = 'denied' | 'invalid_request' | 'conflict' | 'busy' | 'unavailable' | 'disconnected';

type Header = { protocol: typeof PAYMENT_PROTOCOL; version: 1; nonce: string; messageId: string };
type PaymentMethod = 'requestPayment' | 'getPaymentStatus';
type PaymentQuery = { method: PaymentMethod; requestId: string };

export type PaymentRequestFrame = Header & { type: 'request' } & (
  | { method: 'connect' | 'disconnect' }
  | { method: 'getPaymentStatus'; requestId: string }
  | { method: 'requestPayment'; requestId: string; transaction: unknown }
);
export type PaymentResponseFrame = Header & (
  | { type: 'result'; method: 'connect'; result: PaymentAccount }
  | ({ type: 'result'; result: PaymentRequestStatus } & PaymentQuery)
  | ({ type: 'error'; code: PaymentErrorCode } & ({ method: 'connect' } | PaymentQuery))
  | { type: 'event'; method: 'disconnect' }
);

export class PaymentHostError extends Error {
  readonly code: PaymentErrorCode;
  constructor(code: PaymentErrorCode) {
    super({
      denied: 'The payment host declined the request.', invalid_request: 'The payment request is invalid.',
      conflict: 'This request ID already belongs to a different payment.', busy: 'The payment host is busy.',
      unavailable: 'The payment host is unavailable.', disconnected: 'The payment connection has ended.',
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
  return isRecord(value) && value.protocol === PAYMENT_PROTOCOL && value.version === 1 &&
    typeof value.nonce === 'string' && value.nonce.length === 36 && uuid.test(value.nonce) &&
    typeof value.messageId === 'string' && value.messageId.length === 36 && uuid.test(value.messageId);
}
function isAccount(value: unknown): value is PaymentAccount {
  return isRecord(value) && exact(value, ['address', 'network']) && value.network === 'testnet' &&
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
function isErrorCode(value: unknown): value is PaymentErrorCode {
  return typeof value === 'string' && ['denied', 'invalid_request', 'conflict', 'busy', 'unavailable', 'disconnected'].includes(value);
}

/** The host validates the embedded Miden transaction before it opens a payment review. */
export function readPaymentRequest(value: unknown): PaymentRequestFrame | undefined {
  if (!hasHeader(value) || value.type !== 'request') return;
  switch (value.method) {
    case 'connect':
    case 'disconnect':
      if (exact(value, common)) return value as PaymentRequestFrame;
      break;
    case 'getPaymentStatus':
      if (isPaymentRequestId(value.requestId) && exact(value, [...common, 'requestId'])) return value as PaymentRequestFrame;
      break;
    case 'requestPayment':
      if (isPaymentRequestId(value.requestId) && exact(value, [...common, 'requestId', 'transaction'])) return value as PaymentRequestFrame;
  }
}

export function readPaymentResponse(value: unknown): PaymentResponseFrame | undefined {
  if (!hasHeader(value)) return;
  if (value.type === 'event') {
    if (value.method === 'disconnect' && exact(value, common)) return value as PaymentResponseFrame;
    return;
  }
  const payment = value.method === 'requestPayment' || value.method === 'getPaymentStatus';
  if (payment ? !isPaymentRequestId(value.requestId) : value.method !== 'connect') return;
  const keys = payment ? [...common, 'requestId'] : common;
  if (value.type === 'error' && exact(value, [...keys, 'code']) && isErrorCode(value.code)) return value as PaymentResponseFrame;
  if (value.type === 'result' && exact(value, [...keys, 'result']) && (payment ? isStatus(value.result) : isAccount(value.result))) {
    return value as PaymentResponseFrame;
  }
}

function header(nonce: string, messageId: string): Header {
  return { protocol: PAYMENT_PROTOCOL, version: 1, nonce, messageId };
}

/** Construct the public response explicitly so neither the payment payload nor host state can be echoed back. */
export function paymentReply(frame: PaymentRequestFrame, result: PaymentAccount | PaymentRequestStatus): PaymentResponseFrame {
  const base = header(frame.nonce, frame.messageId);
  if (frame.method === 'connect' && isAccount(result)) {
    return { ...base, type: 'result', method: 'connect', result: { address: result.address, network: 'testnet' } };
  }
  if ('requestId' in frame && isStatus(result)) {
    const status: PaymentRequestStatus = result.status === 'included'
      ? { status: result.status, txId: result.txId, block: result.block } : { status: result.status };
    return { ...base, type: 'result', method: frame.method, requestId: frame.requestId, result: status };
  }
  throw new PaymentHostError('invalid_request');
}

export function paymentError(frame: PaymentRequestFrame, code: PaymentErrorCode): PaymentResponseFrame {
  const base = header(frame.nonce, frame.messageId);
  if (!isErrorCode(code)) throw new PaymentHostError('invalid_request');
  if (frame.method === 'connect') return { ...base, type: 'error', method: 'connect', code };
  if ('requestId' in frame) return { ...base, type: 'error', method: frame.method, requestId: frame.requestId, code };
  throw new PaymentHostError('invalid_request');
}

export function paymentDisconnect(nonce: string): PaymentResponseFrame {
  return { ...header(nonce, crypto.randomUUID()), type: 'event', method: 'disconnect' };
}
