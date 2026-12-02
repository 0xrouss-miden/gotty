import type { MidenSession, Review } from '../index.ts';
import { whileActive } from '../lifetime.ts';
import { AccountConflictError, ApprovalPublicationError } from '../miden/errors.ts';
import type { PaymentDecision, PaymentJournal, PaymentRequestKey, SavedPayment } from './journal.ts';
import { paymentFingerprint, readDappPayment } from './payment.ts';
import { PaymentHostError, paymentDisconnect, paymentError, paymentOrigin, paymentReply, readPaymentRequest,
  type PaymentRequestFrame, type PaymentRequestStatus } from './protocol.ts';

type CheckoutSession = Pick<MidenSession, 'address' | 'id' | 'tokenId' | 'signal' | 'prepareSend' | 'cancelReview' | 'authorize' | 'getOperationStatus'>
  & Partial<Pick<MidenSession, 'resumeSignedApproval'>>;
type PublicReview = Extract<Review, { kind: 'send'; visibility: 'public' }>;
export type PaymentApproval = Readonly<{ origin: string; requestId: string; review: PublicReview }>;
export type RequestedPayment = Readonly<{ origin: string; requestId: string; sender: string; recipient: string; faucetId: string; amount: bigint }>;
export type PaymentFrameOptions = {
  frame: HTMLIFrameElement;
  expectedOrigin: string;
  session: CheckoutSession;
  journal: PaymentJournal;
  reviewRequest: (payment: RequestedPayment, signal: AbortSignal) => boolean | Promise<boolean>;
  confirmPayment: (payment: PaymentApproval, signal: AbortSignal) => boolean | Promise<boolean>;
  /** Ask the host user whether to reconcile an approval already signed in this session. */
  confirmApprovalRetry?: (payment: PaymentApproval, signal: AbortSignal) => boolean | Promise<boolean>;
  signal: AbortSignal;
  onClose?: () => void;
};

const frameGrants = new WeakMap<HTMLIFrameElement, () => void>();

async function statusOf(session: CheckoutSession, saved?: SavedPayment): Promise<PaymentRequestStatus> {
  if (saved?.denied) return { status: 'denied' };
  if (!saved?.operation) return { status: 'unknown' };
  const state = await session.getOperationStatus(saved.operation);
  if (state.status !== 'confirmed') return { status: state.status };
  const { proposalId, txId, block } = state.receipt;
  if (proposalId !== saved.operation.proposalId) return { status: 'unknown' };
  return txId && saved.operation.txId === txId && block !== undefined ? { status: 'included', txId, block } : { status: 'confirmed' };
}

/** Call from the wallet host after the user chooses to share this address with this loaded frame. */
export function attachPaymentFrame({ frame, expectedOrigin, session, reviewRequest, confirmPayment, confirmApprovalRetry, journal, signal: hostSignal, onClose }: PaymentFrameOptions): () => void {
  const origin = paymentOrigin(expectedOrigin);
  const peer = frame.contentWindow;
  if (!peer || !frame.isConnected || frame.ownerDocument.defaultView !== window || window.top !== window ||
      origin === window.location.origin) throw new PaymentHostError('invalid_request');
  const lifetime = new AbortController();
  const signal = AbortSignal.any([hostSignal, session.signal, lifetime.signal]);
  signal.throwIfAborted();
  frameGrants.get(frame)?.();
  // The previous grant's onClose can end the wallet session or remove the frame.
  signal.throwIfAborted();
  if (!frame.isConnected || frame.contentWindow !== peer) throw new PaymentHostError('disconnected');
  let documentNonce: string | undefined;
  let closed = false;
  type Intent = NonNullable<ReturnType<typeof readDappPayment>>;
  let active: { requestId: string; intent: Intent; result: Promise<PaymentRequestStatus> } | undefined;

  function close() {
    if (closed) return;
    closed = true;
    frameGrants.delete(frame);
    window.removeEventListener('message', onMessage);
    window.removeEventListener('pagehide', close);
    frame.removeEventListener('load', close);
    signal.removeEventListener('abort', close);
    observer.disconnect();
    lifetime.abort();
    try { if (documentNonce) peer?.postMessage(paymentDisconnect(documentNonce), origin); }
    finally { onClose?.(); }
  }
  function check() {
    if (!frame.isConnected || frame.contentWindow !== peer) close();
    signal.throwIfAborted();
  }
  const keyFor = (requestId: string): PaymentRequestKey => ({ origin, network: 'testnet', accountId: session.id, requestId });

  async function savedStatus(key: PaymentRequestKey) {
    const saved = await journal.get(key);
    check();
    return statusOf(session, saved);
  }

  async function pay(requestId: string, intent: Intent, accountId: (address: string) => string): Promise<PaymentRequestStatus> {
    const key = keyFor(requestId);
    const fingerprint = await paymentFingerprint(intent);
    check();
    const prior = await journal.get(key);
    check();
    if (prior) {
      if (prior.fingerprint !== fingerprint) throw new PaymentHostError('conflict');
      return statusOf(session, prior);
    }

    async function record(decision: PaymentDecision): Promise<PaymentRequestStatus | undefined> {
      check();
      const first = await journal.decide(key, fingerprint, decision);
      check();
      if (first) return;
      const winner = await journal.get(key);
      check();
      if (winner?.fingerprint !== fingerprint) throw new PaymentHostError('conflict');
      return statusOf(session, winner);
    }

    // Let the user decide whether this origin may learn if the account can fund these terms.
    const inspect = await whileActive(signal, () => reviewRequest(Object.freeze({ origin, requestId, sender: session.id,
      recipient: intent.to, faucetId: intent.faucetId, amount: intent.amount }), signal));
    check();
    if (inspect !== true) return await record({ denied: true }) ?? { status: 'denied' };

    const prepared = await session.prepareSend({ ...intent, reusePendingProposal: false });
    const review = Object.freeze({ ...prepared, operation: Object.freeze({ ...prepared.operation }) });
    try {
      check();
      if (review.kind !== 'send' || review.visibility !== 'public' || review.amount !== intent.amount ||
          review.operation.accountId !== session.id || review.operation.network !== 'testnet' ||
          review.operation.proposalId !== review.id || review.fee < 0n) throw new PaymentHostError('invalid_request');
      try {
        if (accountId(review.recipient) !== intent.to || accountId(review.faucetId) !== intent.faucetId ||
            accountId(review.feeFaucetId) !== accountId(session.tokenId)) throw new Error();
      } catch {
        throw new PaymentHostError('invalid_request');
      }
      const approval = Object.freeze({ origin, requestId, review });
      const approve = await whileActive(signal, () => confirmPayment(approval, signal));
      check();
      if (approve !== true) return await record({ denied: true }) ?? { status: 'denied' };
      const recorded = await record({ operation: review.operation });
      if (recorded) return recorded;
      check();
      try { await session.authorize(review.id, signal); }
      catch (error) {
        check();
        if (error instanceof ApprovalPublicationError && error.proposalId === review.id && confirmApprovalRetry && session.resumeSignedApproval) {
          const resume = await whileActive(signal, () => confirmApprovalRetry(approval, signal));
          check();
          if (resume === true) {
            const saved = await journal.get(key);
            check();
            const held = saved?.operation, original = review.operation;
            if (saved?.fingerprint !== fingerprint || !held || saved.denied || held.version !== original.version ||
                held.network !== original.network || held.accountId !== original.accountId || held.guardianCommitment !== original.guardianCommitment ||
                held.proposalId !== review.id || held.nonce !== original.nonce || held.scanFrom !== original.scanFrom ||
                held.approvalExpiresAt !== original.approvalExpiresAt) throw new PaymentHostError('unavailable');
            const status = await statusOf(session, saved);
            check();
            if (held.txId || status.status !== 'unknown') return status;
            // Only the session that still holds this exact signed draft may continue. Never fall back to authorize.
            try { await session.resumeSignedApproval(review.id, signal); }
            catch { check(); }
          }
        }
      }
      check();
      return savedStatus(key);
    } finally { session.cancelReview(review.id); }
  }

  async function requestPayment(requestId: string, transaction: unknown) {
    const intent = readDappPayment(transaction, session);
    if (!intent) throw new PaymentHostError('invalid_request');
    // The merchant entry and connection handshake can run without loading Miden WASM.
    const { accountId } = await import('../miden/address.ts');
    check();
    try { intent.to = accountId(intent.to); intent.faucetId = accountId(intent.faucetId); }
    catch { throw new PaymentHostError('invalid_request'); }
    if (active) {
      if (active.requestId !== requestId) throw new PaymentHostError('busy');
      if (active.intent.to !== intent.to || active.intent.faucetId !== intent.faucetId || active.intent.amount !== intent.amount) {
        throw new PaymentHostError('conflict');
      }
      return active.result;
    }
    const result = pay(requestId, intent, accountId).finally(() => { active = undefined; });
    active = { requestId, intent, result };
    return result;
  }

  async function respond(message: Extract<PaymentRequestFrame, { requestId: string }>) {
    let response;
    try {
      check();
      const status: PaymentRequestStatus = message.method === 'requestPayment' ? await requestPayment(message.requestId, message.transaction)
        : active?.requestId === message.requestId ? { status: 'pending' }
        : await savedStatus(keyFor(message.requestId));
      // An unreadable receipt after signing is inconclusive, even if a custom host returned invalid fields.
      try { response = paymentReply(message, status); }
      catch { response = paymentError(message, 'unavailable'); }
    } catch (error) {
      const code = error instanceof PaymentHostError ? error.code : error instanceof AccountConflictError ? 'busy' : 'unavailable';
      response = paymentError(message, code);
    }
    if (!signal.aborted && frame.isConnected && frame.contentWindow === peer && documentNonce === message.nonce) peer?.postMessage(response, origin);
  }

  function onMessage(event: MessageEvent) {
    if (closed || signal.aborted || !event.isTrusted || event.source !== peer || event.origin !== origin ||
        !frame.isConnected || frame.contentWindow !== peer) return;
    const message = readPaymentRequest(event.data);
    if (!message) return;
    if (message.method === 'connect') {
      if (documentNonce && message.nonce !== documentNonce) return;
      documentNonce = message.nonce;
      peer?.postMessage(paymentReply(message, { network: 'testnet', address: session.address }), origin);
    } else if (documentNonce === message.nonce) {
      if (message.method === 'disconnect') close();
      else if ('requestId' in message) void respond(message);
    }
  }

  // An iframe can be removed or replaced while the host's approval sheet is open.
  const observer = new MutationObserver(() => { if (!frame.isConnected || frame.contentWindow !== peer) close(); });
  observer.observe(frame.ownerDocument.documentElement, { childList: true, subtree: true });
  signal.addEventListener('abort', close, { once: true });
  frame.addEventListener('load', close, { once: true });
  window.addEventListener('pagehide', close, { once: true });
  window.addEventListener('message', onMessage);
  frameGrants.set(frame, close);
  return close;
}
