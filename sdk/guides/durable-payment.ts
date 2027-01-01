import {
  connectMiden, midenMainnet, midenTestnet, parseAmount, SpendingSignatureRejectedError, type ConnectMidenOptions, type EvmWallet, type MidenSession,
  type MidenNetworkName, type ProvingMode, type Review,
} from '@gotty/miden';
import {
  mergeOperationHandle, parseOperationHandle, waitForInclusion, type InclusionResult, type OperationHandle,
  type OperationStatus,
} from '@gotty/miden/operations';

// Legacy server invoices are Testnet only. The server must issue each Mainnet invoice with its deployment.
export type PaymentOrder = Readonly<{ id: string; accountId: string; recipient: string; usdcx: string }> & (
  | Readonly<{ network?: 'testnet'; genesisCommitment?: never }>
  | Readonly<{ network: 'mainnet'; genesisCommitment: string }>
);

export function orderNetwork(order: PaymentOrder) {
  const { network = 'testnet', genesisCommitment } = order;
  if (network === 'testnet' && genesisCommitment === undefined) return midenTestnet;
  if (network === 'mainnet' && genesisCommitment === midenMainnet.genesisCommitment) return midenMainnet;
  throw new Error('Unknown order deployment.');
}

// Bind these calls to the signed-in customer on the server. Reserve with an
// atomic insert. A second request for the same order or proposal must fail.
export interface OrderStore {
  load(order: PaymentOrder, signal: AbortSignal): Promise<unknown | null>;
  reserve(order: PaymentOrder, operation: OperationHandle, signal: AbortSignal): Promise<void>;
  update(order: PaymentOrder, operation: OperationHandle, signal: AbortSignal): Promise<void>;
  /** Atomically mark this proposal declined only while its exact pre-signature checkpoint is current. */
  denyUnsigned?(order: PaymentOrder, operation: OperationHandle, signal: AbortSignal): Promise<boolean>;
}

type Options = {
  wallet: EvmWallet;
  signal: AbortSignal;
  order: PaymentOrder;
  /** The wallet host chooses this independently of the invoice. */
  network?: MidenNetworkName;
  store: OrderStore;
  proving?: ProvingMode;
  reconnect?: ConnectMidenOptions['reconnect'];
  /** Omit this on reload. An existing order is always read-only. */
  confirm?: (review: Review, signal: AbortSignal) => Promise<boolean>;
};

type OrderResult = InclusionResult | { status: 'not_started' | 'declined' | 'unverified' }
  | { status: 'proposal_only'; proposalStatus: OperationStatus['status'] };

// A dialog or a status read can outlive the caller. Stop waiting without closing the host's session.
async function whileActive<T>(signal: AbortSignal, run: () => Promise<T>) {
  signal.throwIfAborted();
  let abort: (() => void) | undefined;
  try {
    const result = await new Promise<T>((resolve, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      void Promise.resolve(run()).then(resolve, reject);
    });
    signal.throwIfAborted();
    return result;
  } finally { if (abort) signal.removeEventListener('abort', abort); }
}

export async function payOrCheckOrder({ wallet, signal, order: input, network = 'testnet', store, proving = 'remote', reconnect, confirm }: Options): Promise<OrderResult> {
  const order = Object.freeze({ ...input });
  const deployment = orderNetwork(order);
  if (deployment.network !== network) throw new Error('Choose the network of the original order.');
  const { accountId, recipient, usdcx } = order;
  const amount = parseAmount(usdcx, deployment.tokenDecimals);
  signal.throwIfAborted();
  const record = await whileActive(signal, () => store.load(order, signal));
  signal.throwIfAborted();
  if (record === null && !confirm) return { status: 'not_started' };
  if (record === 'declined') return { status: 'declined' };
  let checkpoint = record === null ? undefined : parseOperationHandle(record, accountId, network);

  const session = await connectMiden({
    wallet, accountId, signal, network: deployment, proving, ...(reconnect && { reconnect }),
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
      if (!confirm || await whileActive(session.signal, () => confirm(review, session.signal)) !== true) {
        session.cancelReview(review.id);
        return { status: 'declined' };
      }
      session.signal.throwIfAborted();
      await store.reserve(order, review.operation, session.signal);
      checkpoint = review.operation;
      try { await session.authorize(review.id); }
      catch (error) {
        session.signal.throwIfAborted();
        if (error instanceof SpendingSignatureRejectedError && error.proposalId === review.id && !checkpoint.txId &&
            await store.denyUnsigned?.(order, review.operation, session.signal)) return { status: 'declined' };
        throw error;
      }
    }
    return await checkOutput(session, checkpoint, recipient, amount, session.signal);
  } finally {
    await session.close();
  }
}

type OrderReader = Pick<MidenSession, 'network' | 'genesisCommitment' | 'signal' | 'id' | 'tokenId' | 'getOperationStatus' | 'getPublicPaymentOutput'>;

/** Reuse the host's active session for reads. The host still owns its lifetime. */
export async function checkSavedOrder(session: OrderReader, input: PaymentOrder, store: Pick<OrderStore, 'load'>,
  signal = session.signal): Promise<OrderResult> {
  const active = AbortSignal.any([signal, session.signal]);
  active.throwIfAborted();
  const order = Object.freeze({ ...input });
  const deployment = orderNetwork(order);
  if ((session.network ?? 'testnet') !== deployment.network || ((deployment.network === 'mainnet' || session.genesisCommitment !== undefined) &&
      session.genesisCommitment !== deployment.genesisCommitment)) throw new Error('Choose the network of the original order.');
  if (order.accountId !== session.id) throw new Error('Reconnect the original payer to check this order.');
  const record = await whileActive(active, () => store.load(order, active));
  active.throwIfAborted();
  if (record === null) return { status: 'not_started' };
  if (record === 'declined') return { status: 'declined' };
  return checkOutput(session, parseOperationHandle(record, session.id, deployment.network), order.recipient, parseAmount(order.usdcx, deployment.tokenDecimals), active);
}

async function checkOutput(session: OrderReader, checkpoint: OperationHandle, recipientId: string, amount: bigint,
  signal: AbortSignal): Promise<OrderResult> {
  if (!checkpoint.txId) {
    const proposal = await whileActive(signal, () => session.getOperationStatus(checkpoint));
    return { status: 'proposal_only', proposalStatus: proposal.status };
  }
  const outcome = await waitForInclusion(session, checkpoint, { signal });
  if (outcome.status !== 'included') return outcome;
  // Match the invoice to the exact public output, even after the recipient claims it.
  const output = await whileActive(signal, () => session.getPublicPaymentOutput({
    operation: checkpoint, txId: outcome.receipt.txId, recipientId, faucetId: session.tokenId, amount, signal,
  }));
  if (!output || (output.network ?? 'testnet') !== checkpoint.network || output.genesisCommitment !== checkpoint.genesisCommitment ||
      output.block !== outcome.receipt.block || output.txId !== outcome.receipt.txId) return { status: 'unverified' };
  return outcome;
}
