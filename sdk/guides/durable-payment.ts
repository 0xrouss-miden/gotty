import { connectMiden, parseAmount, type EvmWallet, type ProvingMode, type Review } from '@gotty/miden';
import {
  mergeOperationHandle, parseOperationHandle, waitForInclusion, type InclusionResult, type OperationHandle,
  type OperationStatus,
} from '@gotty/miden/operations';

// An immutable, server-issued invoice for a public USDCx payment on testnet.
export type PaymentOrder = Readonly<{ id: string; accountId: string; recipient: string; usdcx: string }>;

// Bind these calls to the signed-in customer on the server. Reserve with an
// atomic insert. A second request for the same order or proposal must fail.
export interface OrderStore {
  load(order: PaymentOrder, signal: AbortSignal): Promise<unknown | null>;
  reserve(order: PaymentOrder, operation: OperationHandle, signal: AbortSignal): Promise<void>;
  update(order: PaymentOrder, operation: OperationHandle, signal: AbortSignal): Promise<void>;
}

type Options = {
  wallet: EvmWallet;
  signal: AbortSignal;
  order: PaymentOrder;
  store: OrderStore;
  proving?: ProvingMode;
  /** Omit this on reload. An existing order is always read-only. */
  confirm?: (review: Review) => Promise<boolean>;
};

type OrderResult = InclusionResult | { status: 'not_started' | 'declined' | 'unverified' }
  | { status: 'proposal_only'; proposalStatus: OperationStatus['status'] };

export async function payOrCheckOrder({ wallet, signal, order: input, store, proving = 'remote', confirm }: Options): Promise<OrderResult> {
  const { id, accountId, recipient, usdcx } = input;
  const order = Object.freeze({ id, accountId, recipient, usdcx });
  const amount = parseAmount(usdcx);
  signal.throwIfAborted();
  const record = await store.load(order, signal);
  signal.throwIfAborted();
  if (record === null && !confirm) return { status: 'not_started' };
  let checkpoint = record === null ? undefined : parseOperationHandle(record, accountId);

  const session = await connectMiden({
    wallet, accountId, signal, proving,
    async onOperationUpdate(next, active) {
      active.throwIfAborted();
      if (!checkpoint) throw new Error('Reserve the reviewed order before signing.');
      const merged = mergeOperationHandle(checkpoint, next);
      // The reservation already saved the review. Write the exact transaction before broadcast.
      if (merged.txId) await store.update(order, merged, active);
      checkpoint = merged;
    },
  });
  try {
    if (!checkpoint) {
      const review = await session.prepareSend({ to: recipient, amount, reusePendingProposal: false });
      if (await confirm?.(review) !== true) {
        session.cancelReview(review.id);
        return { status: 'declined' };
      }
      session.signal.throwIfAborted();
      await store.reserve(order, review.operation, session.signal);
      checkpoint = review.operation;
      await session.authorize(review.id);
    }
    if (!checkpoint.txId) {
      const proposal = await session.getOperationStatus(checkpoint);
      return { status: 'proposal_only', proposalStatus: proposal.status };
    }
    const outcome = await waitForInclusion(session, checkpoint);
    if (outcome.status !== 'included') return outcome;
    // Match the invoice to the exact public output, even after the recipient claims it.
    const output = await session.getPublicPaymentOutput({
      operation: checkpoint, txId: outcome.receipt.txId, recipientId: recipient, faucetId: session.tokenId, amount,
    });
    if (!output || output.block !== outcome.receipt.block || output.txId !== outcome.receipt.txId) return { status: 'unverified' };
    return outcome;
  } finally {
    await session.close();
  }
}
