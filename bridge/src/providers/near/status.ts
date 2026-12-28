import type { Hex } from 'viem';
import { maxMidenAmount } from '../../core/validation.ts';
import { intent, review, time, units, type NearTransfer } from './quote.ts';
import { nearRoute, sourceHash } from './routes.ts';

const states = ['PENDING_DEPOSIT', 'KNOWN_DEPOSIT_TX', 'INCOMPLETE_DEPOSIT', 'PROCESSING', 'SUCCESS', 'REFUNDED', 'FAILED'] as const;
type State = typeof states[number];

export type NearStatus = { transfer: NearTransfer } & (
  | { step: 'deposit' | 'expired' }
  | { step: 'pending' | 'attention'; status: State }
  | { step: 'settled'; status: 'SUCCESS'; midenTxId: Hex; receivedAmount: string }
  | { step: 'refunded'; status: 'REFUNDED'; refundedAmount: string }
);

function transactionHashes(value: unknown, validate: (hash: unknown) => string) {
  if (!Array.isArray(value) || value.length > 32) throw new Error('Invalid 1Click transaction list.');
  return value.map(item => ({ hash: validate(item?.hash) }));
}

function midenHash(hash: unknown): Hex {
  if (typeof hash !== 'string' || !/^0x[0-9a-f]{64}$/i.test(hash) || !BigInt(hash)) throw new Error('Invalid Miden transaction ID.');
  return hash.toLowerCase() as Hex;
}

interface WireStatus {
  status: State;
  updatedAt: string;
  quoteResponse: Partial<NearTransfer['quote']>;
  swapDetails: {
    originChainTxHashes: unknown; destinationChainTxHashes: unknown;
    amountIn?: string; amountOut?: string; refundedAmount?: string; depositedAmount?: string;
  };
}

/** Both sides reverify the quote echo. Only tracing and relay metadata can be missing. */
export function readStatus(value: unknown, transfer: NearTransfer) {
  const { status, updatedAt, quoteResponse, swapDetails } = (value ?? {}) as WireStatus;
  const { quote: original } = transfer;
  if (!states.includes(status) || !quoteResponse?.quoteRequest || !swapDetails ||
      time(updatedAt) > Date.now() + 30_000 || time(updatedAt) < time(original.timestamp) - 30_000) {
    throw new Error('Invalid NEAR status.');
  }
  const echo = review({
    correlationId: original.correlationId, ...quoteResponse,
    quoteRequest: { quoteWaitingTimeMs: original.quoteRequest.quoteWaitingTimeMs, ...quoteResponse.quoteRequest },
  }, intent(transfer), original.quoteRequest.deadline);
  if (echo.id !== transfer.id || echo.quote.signature !== original.signature ||
      echo.quote.quote.depositAddress !== original.quote.depositAddress || echo.expiresAt !== transfer.expiresAt) {
    throw new Error('NEAR status does not match this quote.');
  }
  const route = nearRoute(transfer.route);
  const origins = transactionHashes(swapDetails.originChainTxHashes, hash => sourceHash(route, hash));
  const destinations = transactionHashes(swapDetails.destinationChainTxHashes, midenHash);
  const { amountIn, amountOut, refundedAmount, depositedAmount } = swapDetails;
  if (![amountIn, amountOut, refundedAmount, depositedAmount].every(amount => amount == null || units(amount))) {
    throw new Error('Invalid NEAR settlement amount.');
  }
  // A valid but conflicting transaction needs review. Recompute this from
  // the original receipt on both sides, even if the relay reports success.
  const hashConflict = transfer.sourceHash !== undefined && origins.some(tx => tx.hash !== transfer.sourceHash);
  const amountConflict = [amountIn, depositedAmount].some(amount => amount != null && amount !== transfer.amount);
  const sourceConflict = hashConflict || (amountConflict &&
    (status === 'PROCESSING' || status === 'SUCCESS' || status === 'REFUNDED'));
  if (!sourceConflict) {
    const invalidPayout = status === 'SUCCESS' && (origins.length > 1 || destinations.length > 1 ||
      (amountOut != null && (BigInt(amountOut) < BigInt(transfer.minimumOutput) || BigInt(amountOut) > maxMidenAmount)));
    const invalidRefund = status === 'REFUNDED' && refundedAmount != null && BigInt(refundedAmount) > BigInt(transfer.amount);
    if (invalidPayout || invalidRefund) throw new Error('NEAR settlement does not match this deposit.');
  }
  // Drop upstream URLs, diagnostic strings and other unrelated metadata.
  return { status, updatedAt, quoteResponse: original, sourceConflict,
    swapDetails: { originChainTxHashes: origins, destinationChainTxHashes: destinations, amountIn, depositedAmount, amountOut, refundedAmount } };
}

export function settlement(transfer: NearTransfer, value: unknown): NearStatus {
  const { status, swapDetails, sourceConflict } = readStatus(value, transfer);
  if (sourceConflict) return { transfer, step: 'attention', status };
  const { originChainTxHashes: origins, destinationChainTxHashes: destinations, amountOut, refundedAmount } = swapDetails;
  // A notification or a refund can name a different transaction. Only adopt
  // a unique deposit credited by 1Click to the original signed quote.
  if (!transfer.sourceHash && origins.length === 1 && (status === 'PROCESSING' || status === 'SUCCESS')) {
    transfer = Object.freeze({ ...transfer, sourceHash: origins[0].hash });
  }
  if (status === 'SUCCESS' && origins.length === 1 && destinations.length === 1 && amountOut) {
    return { transfer, step: 'settled', status, midenTxId: midenHash(destinations[0].hash), receivedAmount: amountOut };
  }
  if (status === 'REFUNDED' && transfer.sourceHash && origins.length && !destinations.length && refundedAmount && refundedAmount !== '0') {
    return { transfer, step: 'refunded', status, refundedAmount };
  }
  const attention = status === 'FAILED' || status === 'INCOMPLETE_DEPOSIT' || status === 'REFUNDED';
  return { transfer, step: attention ? 'attention' : 'pending', status };
}
