import { WalletTransactionError } from '@miden-sdk/miden-wallet-adapter-base/dist/errors.js';
import type { PaymentRequestStatus } from '../dapp/protocol.ts';

type PaymentStatus = Exclude<PaymentRequestStatus['status'], 'included'>;
const statusMessage: Record<PaymentStatus, string> = {
  pending: 'The transaction is pending. Check this request for its transaction ID.',
  confirmed: 'The proposal was confirmed. Check this request for its transaction ID.',
  unknown: 'The transaction outcome is unknown. Check the original request before trying again.',
  denied: 'The wallet declined the request.',
  expired: 'The approval expired.',
  replaced: 'The proposal was replaced.',
};

/** An invoice with a known request ID and no verified Miden transaction ID in this response. */
export class GottyPaymentStatusError extends WalletTransactionError {
  override name = 'GottyPaymentStatusError';
  readonly requestId: string;
  readonly status: PaymentStatus;

  constructor(requestId: string, status: PaymentStatus, cause?: unknown) {
    super(statusMessage[status], cause);
    this.requestId = requestId;
    this.status = status;
  }
}

/** This order has no verified claim receipt. The note may still be awaiting funding or already consumed. */
export class GottyPrivateClaimUnavailableError extends WalletTransactionError {
  override name = 'GottyPrivateClaimUnavailableError';
  readonly requestId: string;

  constructor(requestId: string) {
    super('This private payout is unavailable. Check the original request for its receipt.');
    this.requestId = requestId;
  }
}

/** A read failed. The caller can keep its original transaction hash and retry the lookup. */
export class GottyPaymentOutputError extends WalletTransactionError {
  override name = 'GottyPaymentOutputError';
  readonly txHash: string;
  readonly reason: 'unavailable' | 'timeout' | 'disconnected';

  constructor(txHash: string, reason: GottyPaymentOutputError['reason'], cause?: unknown) {
    super({ unavailable: 'The public payment output is unavailable.', timeout: 'The payment output lookup timed out.',
      disconnected: 'The wallet disconnected during the payment output lookup.' }[reason], cause);
    this.txHash = txHash;
    this.reason = reason;
  }
}
