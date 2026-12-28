import { quoteHash, verifyQuoteSignature, type QuoteResponse } from '@defuse-protocol/one-click-sdk-typescript';
import { bech32m } from '@scure/base';
import type { Deadline } from '../../core/deadline.ts';
import type { Frozen } from '../../core/types.ts';
import { maxMidenAmount } from '../../core/validation.ts';
import { nearRoute, sameSender, sourceHash, validAddress, type NearRoute } from './routes.ts';

export type NearOwner = Readonly<{ sender: string; recipient: string }>;
export type Intent = NearOwner & Readonly<{ route: string; amount: string }>;
export type NearTransfer = Intent & Frozen<{
  id: string;
  quote: QuoteResponse;
  output: string;
  minimumOutput: string;
  expiresAt: number;
  phase: 'review' | 'attempted';
  sourceHash?: string;
}>;

export function units(value: unknown): value is string {
  return typeof value === 'string' && /^(0|[1-9]\d{0,77})$/.test(value);
}

function recipientAccount(value: unknown) {
  if (typeof value !== 'string' || !/^mm1[0-9a-z]{32}(_qr7qqq9wr6w)?$/.test(value)) return;
  const [account] = value.split('_');
  const decoded = bech32m.decodeUnsafe(account);
  const bytes = decoded && bech32m.fromWordsUnsafe(decoded.words);
  if (bytes && bytes.length === 16 && bytes[0] === 232) return account;
}

export function intent(value: unknown): Intent {
  const { sender, recipient, route, amount } = (value ?? {}) as Intent;
  const asset = nearRoute(route);
  const limit = asset.network === 'bitcoin' ? 2_100_000_000_000_000n :
    (1n << (asset.network === 'near' ? 128n : asset.network === 'solana' ? 64n : 256n)) - 1n;
  if (!validAddress(asset, sender) || !recipientAccount(recipient) || !units(amount) || amount === '0' || BigInt(amount) > limit) {
    throw new Error('Check the mainnet sender, Miden mainnet address and positive source base units.');
  }
  return Object.freeze({ route, sender, recipient, amount });
}

function windowMs(route: NearRoute) {
  return route.network === 'bitcoin' ? 3_600_000 : 600_000;
}

export function quoteRequest(input: Intent, deadline?: string) {
  const route = nearRoute(input.route);
  return {
    dry: false, swapType: 'EXACT_INPUT', slippageTolerance: 100,
    depositType: 'ORIGIN_CHAIN', refundType: 'ORIGIN_CHAIN', recipientType: 'DESTINATION_CHAIN',
    originAsset: route.originAsset, destinationAsset: route.destinationAsset,
    amount: input.amount, refundTo: input.sender, recipient: input.recipient,
    deadline: deadline ?? new Date(Date.now() + windowMs(route)).toISOString(),
    confidentiality: 'basic', quoteWaitingTimeMs: 0,
  };
}

export function time(value: unknown) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/.test(value) ||
      !Number.isFinite(Date.parse(value))) throw new Error('Invalid 1Click timestamp.');
  return Date.parse(value);
}

// Do not retain references to mutable wallet, transport or host storage objects.
export function freeze<T>(value: T): Frozen<T> {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value as Frozen<T>;
}

// Clock checks apply to new deposits. Restoring an existing receipt must
// still work if the host clock moves behind the signed quote.
export function isLive(transfer: NearTransfer) {
  const now = Date.now();
  return time(transfer.quote.timestamp) <= now + 30_000 && now < transfer.expiresAt;
}

export function requireLive(transfer: NearTransfer, deadline?: Deadline) {
  if (deadline?.expired || !isLive(transfer)) throw new Error('NEAR quote expired or the device clock is incorrect. Review a new quote.');
}

export function review(value: unknown, input: Intent, deadline?: string): NearTransfer {
  const raw = JSON.stringify(value);
  if (!raw || raw.length > 24_576) throw new Error('Invalid NEAR quote.');
  const response: QuoteResponse = JSON.parse(raw);
  const { quoteRequest: request, quote, timestamp, signature, correlationId } = response ?? {};
  if (!request || !quote || typeof signature !== 'string' || signature.length > 120 ||
      typeof correlationId !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(correlationId)) throw new Error('Invalid NEAR quote.');
  const route = nearRoute(input.route);
  const expected = quoteRequest(input, deadline ?? request.deadline);
  for (const [key, field] of Object.entries(expected)) {
    // The relay can raise its wait time independently of the transfer.
    if (key !== 'quoteWaitingTimeMs' && request[key as keyof typeof request] !== field) {
      throw new Error('NEAR quote does not match the reviewed transfer.');
    }
  }
  if ((request.depositMode !== undefined && request.depositMode !== 'SIMPLE') ||
      [request, quote].some(item => ['depositMemo', 'depositAttachment', 'attachment', 'customRecipientMsg',
        'virtualChainRecipient', 'virtualChainRefundRecipient', 'chainDepositAddresses'].some(name => name in item)) ||
      !validAddress(route, quote.depositAddress) || sameSender(route, quote.depositAddress, input.sender) ||
      (request.quoteWaitingTimeMs !== undefined && (!Number.isSafeInteger(request.quoteWaitingTimeMs) || request.quoteWaitingTimeMs < 0))) {
    throw new Error('Expected a simple deposit to a valid source-chain address.');
  }
  const issued = time(timestamp);
  const cutoff = time(request.deadline);
  // The deposit deadline may be later than the request's refund deadline.
  const expiresAt = Math.min(issued + 600_000, cutoff, quote.deadline === undefined ? Infinity : time(quote.deadline),
    quote.timeWhenInactive === undefined ? Infinity : time(quote.timeWhenInactive));
  if (cutoff > issued + windowMs(route) + 30_000 || expiresAt <= issued ||
      !Number.isFinite(quote.timeEstimate) || quote.timeEstimate < 0 || quote.timeEstimate > 604_800 ||
      ![quote.amountInFormatted, quote.amountInUsd, quote.amountOutFormatted, quote.amountOutUsd]
        .every(item => typeof item === 'string' && item.length <= 100) ||
      ![quote.refundFee, quote.withdrawFee].every(item => item === undefined || units(item)) ||
      quote.amountIn !== input.amount || !units(quote.minAmountIn) || BigInt(quote.minAmountIn) > BigInt(input.amount) ||
      !units(quote.amountOut) || BigInt(quote.amountOut) > maxMidenAmount || !units(quote.minAmountOut) ||
      BigInt(quote.minAmountOut) <= 0n || BigInt(quote.minAmountOut) > BigInt(quote.amountOut) ||
      BigInt(quote.minAmountOut) < BigInt(quote.amountOut) * 99n / 100n) {
    throw new Error('Invalid NEAR quote terms.');
  }
  // The verifier uses the SDK's pinned 1Click manager key, never a caller-provided key.
  if (!verifyQuoteSignature(response)) throw new Error('Invalid NEAR quote signature.');
  return freeze({ ...input, id: quoteHash(response), quote: response, output: quote.amountOut,
    minimumOutput: quote.minAmountOut, expiresAt, phase: 'review' as const });
}

export function parseNearTransfer(value: unknown, owner: NearOwner): NearTransfer {
  const input = intent(value);
  // Compare accounts on reconnect, but verify the exact addresses in the signed quote.
  if (!sameSender(nearRoute(input.route), input.sender, owner.sender) ||
      recipientAccount(input.recipient) !== recipientAccount(owner.recipient)) {
    throw new Error('This transfer belongs to another account.');
  }
  const saved = value as NearTransfer;
  const transfer = review(saved.quote, input);
  if (transfer.id !== saved.id || transfer.minimumOutput !== saved.minimumOutput ||
      transfer.output !== saved.output || transfer.expiresAt !== saved.expiresAt ||
      (saved.phase !== 'review' && saved.phase !== 'attempted') || (saved.phase === 'review' && saved.sourceHash !== undefined)) {
    throw new Error('Invalid NEAR transfer checkpoint.');
  }
  return Object.freeze({ ...transfer, phase: saved.phase, ...(saved.sourceHash !== undefined && {
    sourceHash: sourceHash(nearRoute(input.route), saved.sourceHash),
  }) });
}
