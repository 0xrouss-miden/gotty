import { mainnetGenesis, networkScope, testnetGenesis, type MidenNetworkName, type NetworkScope } from '../miden/deployment.ts';
import { isNetworkAddress } from '../miden/asset-metadata.ts';
import { validateAmount } from '../miden/amount.ts';
import { isNoteFile } from './swap.ts';

export const PAYMENT_PROTOCOL = 'gotty:payment';
export const PAYMENT_REQUEST_TIMEOUT = 60_000;

// The original wire format is Testnet only. Every Mainnet frame (including a port reply or a
// disconnect) carries the deployment in its protocol, before any address or private data is shared.
export const MAINNET_PAYMENT_PROTOCOL = `gotty:payment:mainnet:${mainnetGenesis}` as const;
type PaymentProtocol = typeof PAYMENT_PROTOCOL | typeof MAINNET_PAYMENT_PROTOCOL;
export function paymentProtocol(network: MidenNetworkName): PaymentProtocol {
  if (network === 'mainnet') return MAINNET_PAYMENT_PROTOCOL;
  if (network === 'testnet') return PAYMENT_PROTOCOL;
  throw new PaymentHostError('invalid_request');
}
function protocolNetwork(protocol: PaymentProtocol) {
  return protocol === MAINNET_PAYMENT_PROTOCOL ? 'mainnet' : 'testnet';
}

export function sessionScope({ network = 'testnet', genesisCommitment }: { network?: MidenNetworkName; genesisCommitment?: string }) {
  if (network === 'testnet' ? genesisCommitment !== undefined && genesisCommitment !== testnetGenesis
    : network !== 'mainnet' || genesisCommitment !== mainnetGenesis) throw new PaymentHostError('invalid_request');
  return networkScope(network);
}

export type PaymentAccount = NetworkScope & Readonly<{ address: string }>;
export const privateSwapFeatures = Object.freeze(['privateSwapFill'] as const);
export const privateClaimFeatures = Object.freeze(['privateP2idClaim'] as const);
export const bothPrivateFeatures = Object.freeze(['privateSwapFill', 'privateP2idClaim'] as const);
export const privateSendFeatures = Object.freeze(['privateP2idSend'] as const);
export const publicOutputFeatures = Object.freeze(['publicPaymentOutput'] as const);
export const fungibleAssetFeatures = Object.freeze(['fungibleAssets'] as const);
export const featureOrder = Object.freeze([...privateSwapFeatures, ...privateClaimFeatures, ...privateSendFeatures, ...publicOutputFeatures, ...fungibleAssetFeatures] as const);
export type PaymentFeature = typeof featureOrder[number];
export type BothRequestedFeatures = typeof bothPrivateFeatures | readonly ['privateP2idClaim', 'privateSwapFill'];
type FeatureOrders<F extends PaymentFeature, All extends PaymentFeature = F> = F extends unknown
  ? readonly [F] | readonly [F, ...FeatureOrders<Exclude<All, F>>] : never;
export type RequestedFeatures = FeatureOrders<PaymentFeature>;
export type GrantedFeatures = RequestedFeatures;
const featureSets = new Map<string, GrantedFeatures>();
type GrantedAccount = PaymentAccount & Readonly<{ features: RequestedFeatures; expectedRecipientId?: string }>;
export type SwapPaymentAccount = PaymentAccount & Readonly<{ features: typeof privateSwapFeatures }>;
export type PaymentRequestStatus =
  | { status: 'pending' | 'unknown' | 'denied' | 'expired' | 'replaced' | 'confirmed' }
  | { status: 'included'; txId: string; block: number };
type PublicErrorCode = 'denied' | 'invalid_request' | 'conflict' | 'busy' | 'unavailable' | 'disconnected';
type GrantErrorCode = PublicErrorCode | 'unsupported_feature';
export type PaymentErrorCode = GrantErrorCode | 'note_unavailable';

type Version = 1 | 2;
type Header<V extends Version = Version> = { protocol: PaymentProtocol; version: V; nonce: string; messageId: string };
type PublicRequest =
  | { method: 'disconnect' }
  | { method: 'getPaymentStatus'; requestId: string }
  | { method: 'requestPayment'; requestId: string; transaction: unknown };
type PrivateMethod = 'requestSwapFill' | 'requestPrivateClaim' | 'requestPrivatePayment';
type DeliveryMethod = 'getPrivatePaymentFile' | 'ackPrivatePaymentFile';
type PrivateRequest = { [M in PrivateMethod]: { requestId: string; transaction: unknown; method: M } }[PrivateMethod];
type FileRequest = { method: 'getPrivatePaymentFile'; requestId: string };
type AckRequest = { method: 'ackPrivatePaymentFile'; requestId: string; noteId: string; digest: string };
export type { PublicPaymentOutput } from '../miden/operation-recovery/types.ts';
export type PublicOutputResult = { txId: string; block: number; noteId: string; noteBytes: string } | null;
type OutputRequest = { method: 'getPublicPaymentOutput'; requestId: string; txId: string; transaction: unknown };
export type FungibleBalance = { faucetId: string; amount: string };
export type AssetReadFrame = Header<2> & { type: 'request'; method: 'requestAssets'; sequence: number };
export type AssetResultFrame = Omit<AssetReadFrame, 'type'> & ({ type: 'result'; result: FungibleBalance[] } | { type: 'error'; code: 'denied' | 'busy' | 'unavailable' | 'unsupported_feature' });
type CancelOutput = { method: 'cancelPublicPaymentOutput'; requestId: string; txId: string };
export type PrivateFileResult = { state: 'awaiting-funding' | 'unavailable' } | { state: 'ready'; noteId: string; noteBytes: string };
export type PrivateAckResult = { state: 'acknowledged' | 'unavailable' };
export type PaymentRequestFrame = AssetReadFrame | { type: 'request' } & (
  | Header<1> & (PublicRequest | { method: 'connect' })
  | Header<2> & (PublicRequest | PrivateRequest | FileRequest | AckRequest | OutputRequest | CancelOutput | { method: 'connect'; requiredFeatures: RequestedFeatures; expectedRecipientId?: string })
);
type PublicMethod = 'requestPayment' | 'getPaymentStatus';
type Response<A, M extends string, E extends PaymentErrorCode, ErrorMethod extends string = M> =
  | { type: 'result'; method: 'connect'; result: A }
  | { type: 'result'; result: PaymentRequestStatus; method: M; requestId: string }
  | ({ type: 'error'; code: E } & ({ method: 'connect' } | { method: ErrorMethod; requestId: string }))
  | { type: 'event'; method: 'disconnect' };
export type PaymentResponseFrame =
  | Header<1> & Response<PaymentAccount, PublicMethod, PublicErrorCode>
  | Header<2> & (Response<GrantedAccount, PublicMethod | PrivateMethod, GrantErrorCode, PublicMethod | PrivateMethod | DeliveryMethod | 'getPublicPaymentOutput'>
    | { type: 'result'; method: 'getPublicPaymentOutput'; requestId: string; result: PublicOutputResult }
    | { type: 'result'; method: 'getPrivatePaymentFile'; requestId: string; result: PrivateFileResult }
    | { type: 'result'; method: 'ackPrivatePaymentFile'; requestId: string; result: PrivateAckResult }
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
  return isRecord(value) && (value.protocol === PAYMENT_PROTOCOL || value.protocol === MAINNET_PAYMENT_PROTOCOL) && (value.version === 1 || value.version === 2) &&
    typeof value.nonce === 'string' && value.nonce.length === 36 && uuid.test(value.nonce) &&
    typeof value.messageId === 'string' && value.messageId.length === 36 && uuid.test(value.messageId);
}
/** Snapshot the granted set in canonical order, even when the caller supplied a different order. */
export function canonicalFeatures(value: unknown): GrantedFeatures | undefined {
  if (!Array.isArray(value)) return;
  const length = value.length;
  if (length < 1 || length > featureOrder.length) return;
  const keys = Object.keys(value);
  if (keys.length !== length || keys.some((key, index) => key !== String(index))) return;
  const requested: unknown[] = keys.map(key => value[Number(key)]);
  const ordered = featureOrder.filter(feature => requested.includes(feature));
  if (ordered.length !== length) return; // unknown or duplicate feature
  const key = ordered.join(',');
  let grant = featureSets.get(key);
  if (!grant) {
    grant = Object.freeze(ordered) as GrantedFeatures;
    featureSets.set(key, grant); // bounded by the subsets of featureOrder; identity scopes reconnects
  }
  return grant;
}
function isFeatureGrant(value: Record<string, unknown>, featureKey: 'requiredFeatures' | 'features', fields: string[]) {
  const features = canonicalFeatures(value[featureKey]);
  if (!features) return false;
  if (!Object.hasOwn(value, 'expectedRecipientId')) return exact(value, [...fields, featureKey]);
  return exact(value, [...fields, featureKey, 'expectedRecipientId']) && features.some(feature => feature === 'privateP2idSend') &&
    typeof value.expectedRecipientId === 'string' && value.expectedRecipientId.length === 32 && /^0x[0-9a-f]{30}$/.test(value.expectedRecipientId);
}
function isAccount(value: unknown, version: Version, protocol: PaymentProtocol): value is PaymentAccount {
  const network = protocolNetwork(protocol);
  const fields = network === 'testnet' ? ['address', 'network'] : ['address', 'network', 'genesisCommitment'];
  if (!isRecord(value) || value.network !== network || value.genesisCommitment !== networkScope(network).genesisCommitment ||
      !(version === 1 ? exact(value, fields) : isFeatureGrant(value, 'features', fields))) return false;
  const { address } = value;
  return isNetworkAddress(address, network) && address === address.toLowerCase();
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
export function isWordId(value: unknown): value is string {
  return typeof value === 'string' && value.length === 66 && /^0x[0-9a-f]{64}$/.test(value);
}
function isDigest(value: unknown): value is string {
  return typeof value === 'string' && value.length === 64 && /^[0-9a-f]{64}$/.test(value);
}
function copyFileResult(value: unknown): PrivateFileResult | undefined {
  if (!isRecord(value)) return;
  const state = value.state;
  if ((state === 'awaiting-funding' || state === 'unavailable') && exact(value, ['state'])) return { state };
  if (state !== 'ready' || !exact(value, ['state', 'noteId', 'noteBytes'])) return;
  const { noteId, noteBytes } = value;
  if (isWordId(noteId) && isNoteFile(noteBytes)) return { state, noteId, noteBytes };
}
function copyOutputResult(value: unknown): PublicOutputResult | undefined {
  if (value === null) return null;
  if (!isRecord(value) || !exact(value, ['txId', 'block', 'noteId', 'noteBytes'])) return;
  const { txId, block, noteId, noteBytes } = value;
  if (isWordId(txId) && isWordId(noteId) && typeof block === 'number' && Number.isInteger(block) &&
      block >= 0 && block <= 0xffffffff && isNoteFile(noteBytes)) return { txId, block, noteId, noteBytes };
}
function copyAckResult(value: unknown): PrivateAckResult | undefined {
  if (!isRecord(value) || !exact(value, ['state'])) return;
  const state = value.state;
  if (state === 'acknowledged' || state === 'unavailable') return { state };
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
        if (isFeatureGrant(value, 'requiredFeatures', common)) return value as PaymentRequestFrame;
        break;
      }
      if (exact(value, common)) return value as PaymentRequestFrame;
      break;
    case 'requestAssets':
      if (value.version === 2 && Number.isSafeInteger(value.sequence) && (value.sequence as number) > 0 && exact(value, [...common, 'sequence'])) return value as AssetReadFrame;
      break;
    case 'disconnect':
      if (exact(value, common)) return value as PaymentRequestFrame;
      break;
    case 'getPaymentStatus':
      if (isPaymentRequestId(value.requestId) && exact(value, [...common, 'requestId'])) return value as PaymentRequestFrame;
      break;
    case 'getPublicPaymentOutput':
    case 'cancelPublicPaymentOutput': {
      const fields = value.method === 'getPublicPaymentOutput' ? [...common, 'requestId', 'txId', 'transaction'] : [...common, 'requestId', 'txId'];
      if (value.version === 2 && isPaymentRequestId(value.requestId) && isWordId(value.txId) && exact(value, fields)) return value as PaymentRequestFrame;
      break;
    }
    case 'getPrivatePaymentFile':
      if (value.version === 2 && isPaymentRequestId(value.requestId) && exact(value, [...common, 'requestId'])) return value as PaymentRequestFrame;
      break;
    case 'ackPrivatePaymentFile':
      if (value.version === 2 && isPaymentRequestId(value.requestId) && isWordId(value.noteId) && isDigest(value.digest) &&
          exact(value, [...common, 'requestId', 'noteId', 'digest'])) return value as PaymentRequestFrame;
      break;
    case 'requestPrivatePayment':
    case 'requestPayment':
    case 'requestSwapFill':
    case 'requestPrivateClaim':
      if (value.method !== 'requestPayment' && value.version !== 2) break;
      if (isPaymentRequestId(value.requestId) && exact(value, [...common, 'requestId', 'transaction'])) return value as PaymentRequestFrame;
  }
}

// A private vault reply travels only on the reading document's transferred port.
export function assetResult(frame: AssetReadFrame, data: unknown): Extract<AssetResultFrame, { type: 'result' }> {
  if (!Array.isArray(data)) throw new PaymentHostError('unavailable');
  const assets: FungibleBalance[] = [];
  const issuers = new Set<string>();
  const length = data.length;
  if (Object.keys(data).length !== length) throw new PaymentHostError('unavailable');
  for (let i = 0; i < length; i++) {
    const asset: unknown = data[i];
    if (!isRecord(asset) || !exact(asset, ['faucetId', 'amount'])) throw new PaymentHostError('unavailable');
    const { faucetId, amount } = asset;
    if (!isNetworkAddress(faucetId, protocolNetwork(frame.protocol), true) || issuers.has(faucetId) || typeof amount !== 'string' ||
        amount.length > 19 || !/^[1-9][0-9]*$/.test(amount)) throw new PaymentHostError('unavailable');
    try { validateAmount(BigInt(amount)); } catch { throw new PaymentHostError('unavailable'); }
    issuers.add(faucetId);
    assets.push({ faucetId, amount });
  }
  return { ...frame, type: 'result', result: assets };
}

export function readAssetResult(frame: AssetReadFrame, data: unknown): FungibleBalance[] {
  if (hasHeader(data) && data.protocol === frame.protocol && data.version === 2 && data.nonce === frame.nonce && data.messageId === frame.messageId &&
      data.method === 'requestAssets' && data.sequence === frame.sequence) {
    if (data.type === 'result' && exact(data, [...common, 'sequence', 'result'])) return assetResult(frame, data.result).result;
    if (data.type === 'error' && exact(data, [...common, 'sequence', 'code']) &&
        (data.code === 'denied' || data.code === 'busy' || data.code === 'unsupported_feature')) throw new PaymentHostError(data.code);
  }
  throw new PaymentHostError('unavailable');
}

export function readPaymentResponse(value: unknown): PaymentResponseFrame | undefined {
  if (!hasHeader(value)) return;
  if (value.type === 'event') {
    if (value.method === 'disconnect' && exact(value, common)) return value as PaymentResponseFrame;
    return;
  }
  const payment = value.method === 'requestPayment' || value.method === 'getPaymentStatus' ||
    (value.version === 2 && (value.method === 'requestSwapFill' || value.method === 'requestPrivateClaim' || value.method === 'requestPrivatePayment'));
  const delivery = value.version === 2 && (value.method === 'getPrivatePaymentFile' || value.method === 'ackPrivatePaymentFile');
  const output = value.version === 2 && value.method === 'getPublicPaymentOutput';
  const ordered = payment || delivery || output;
  if (ordered ? !isPaymentRequestId(value.requestId) : value.method !== 'connect') return;
  const keys = ordered ? [...common, 'requestId'] : common;
  if (value.type === 'error' && exact(value, [...keys, 'code']) && isErrorCode(value.code, value.version, value.method)) return value as PaymentResponseFrame;
  if (value.type !== 'result' || !exact(value, [...keys, 'result'])) return;
  if (output) {
    const result = copyOutputResult(value.result);
    if (result !== undefined) return { ...header(value.nonce, value.messageId, 2, value.protocol), type: 'result', method: 'getPublicPaymentOutput',
      requestId: value.requestId as string, result };
    return;
  }
  if (delivery) {
    const base = { ...header(value.nonce, value.messageId, 2, value.protocol), type: 'result' as const, requestId: value.requestId as string };
    if (value.method === 'getPrivatePaymentFile') {
      const result = copyFileResult(value.result);
      if (result) return { ...base, method: 'getPrivatePaymentFile', result };
    } else {
      const result = copyAckResult(value.result);
      if (result) return { ...base, method: 'ackPrivatePaymentFile', result };
    }
    return;
  }
  if (payment ? isStatus(value.result) : isAccount(value.result, value.version, value.protocol)) return value as PaymentResponseFrame;
}

function header<V extends Version>(nonce: string, messageId: string, version: V, protocol: PaymentProtocol): Header<V> {
  return { protocol, version, nonce, messageId };
}

/** Construct the public response explicitly so neither the payment payload nor host state can be echoed back. */
export function paymentReply(frame: PaymentRequestFrame, result: PaymentAccount | GrantedAccount | PaymentRequestStatus): PaymentResponseFrame {
  const base = header(frame.nonce, frame.messageId, frame.version, frame.protocol);
  if (frame.method === 'connect' && isAccount(result, frame.version, frame.protocol)) {
    const account = { address: result.address, ...networkScope(result.network) } as const;
    if (frame.version === 1) return { ...base, version: 1, type: 'result', method: 'connect', result: account };
    const features = canonicalFeatures(frame.requiredFeatures);
    if (features && 'features' in result && canonicalFeatures(result.features) === features &&
        result.expectedRecipientId === frame.expectedRecipientId) {
      const pin = frame.expectedRecipientId;
      return { ...base, version: 2, type: 'result', method: 'connect', result: { ...account, features,
        ...(pin !== undefined && { expectedRecipientId: pin }) } };
    }
  }
  if ('requestId' in frame && frame.method !== 'getPrivatePaymentFile' && frame.method !== 'ackPrivatePaymentFile' &&
      frame.method !== 'getPublicPaymentOutput' && frame.method !== 'cancelPublicPaymentOutput' && isStatus(result)) {
    const status: PaymentRequestStatus = result.status === 'included'
      ? { status: result.status, txId: result.txId, block: result.block } : { status: result.status };
    const reply = { ...base, type: 'result', requestId: frame.requestId, result: status } as const;
    return frame.method !== 'requestPayment' && frame.method !== 'getPaymentStatus'
      ? { ...reply, version: 2, method: frame.method } : { ...reply, method: frame.method };
  }
  throw new PaymentHostError('invalid_request');
}

/** A verified public output is available only in response to its original invoice and transaction ID. */
export function publicOutputReply(frame: Extract<PaymentRequestFrame, { method: 'getPublicPaymentOutput' }>, source: PublicOutputResult): PaymentResponseFrame {
  const result = copyOutputResult(source);
  if (result === undefined || (result !== null && result.txId !== frame.txId)) throw new PaymentHostError('unavailable');
  return { ...header(frame.nonce, frame.messageId, 2, frame.protocol), type: 'result', method: frame.method, requestId: frame.requestId, result };
}

/** The private note can leave the host only through the dedicated delivery result. */
export function privateFileReply(frame: PaymentRequestFrame, source: PrivateFileResult): PaymentResponseFrame {
  const result = copyFileResult(source);
  if (frame.version !== 2 || frame.method !== 'getPrivatePaymentFile' || !result) throw new PaymentHostError('invalid_request');
  return { ...header(frame.nonce, frame.messageId, 2, frame.protocol), type: 'result', method: frame.method, requestId: frame.requestId, result };
}
export function privateAckReply(frame: PaymentRequestFrame, source: PrivateAckResult): PaymentResponseFrame {
  const result = copyAckResult(source);
  if (frame.version !== 2 || frame.method !== 'ackPrivatePaymentFile' || !result) throw new PaymentHostError('invalid_request');
  return { ...header(frame.nonce, frame.messageId, 2, frame.protocol), type: 'result', method: frame.method, requestId: frame.requestId, result };
}

export function paymentError(frame: PaymentRequestFrame, code: PaymentErrorCode): PaymentResponseFrame {
  const base = header(frame.nonce, frame.messageId, frame.version, frame.protocol);
  if (frame.method === 'cancelPublicPaymentOutput' || !isErrorCode(code, frame.version, frame.method)) throw new PaymentHostError('invalid_request');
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
    return (frame.method !== 'requestPayment' && frame.method !== 'getPaymentStatus') || code === 'unsupported_feature'
      ? { ...reply, version: 2, method: frame.method, code } : { ...reply, method: frame.method, code };
  }
  throw new PaymentHostError('invalid_request');
}

export function paymentDisconnect(nonce: string, version: Version = 1, protocol: PaymentProtocol = PAYMENT_PROTOCOL): PaymentResponseFrame {
  return { ...header(nonce, crypto.randomUUID(), version, protocol), type: 'event', method: 'disconnect' };
}
