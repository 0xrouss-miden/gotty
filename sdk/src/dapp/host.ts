import type { MidenSession, Review } from '../index.ts';
import { whileActive } from '../lifetime.ts';
import { AccountConflictError } from '../miden/errors.ts';
import type { PaymentJournal, PaymentRequestKey, SavedPayment } from './journal.ts';
import { paymentFingerprint, readDappPayment } from './payment.ts';
import { PaymentHostError, paymentDisconnect, paymentError, paymentOrigin, paymentReply, readPaymentRequest,
  type PaymentRequestFrame, type PaymentRequestStatus } from './protocol.ts';

type CheckoutSession = Pick<MidenSession, 'address' | 'id' | 'signal' | 'prepareSend' | 'cancelReview' | 'authorize' | 'getOperationStatus'>;
type PublicReview = Extract<Review, { kind: 'send'; visibility: 'public' }>;
export type PaymentApproval = Readonly<{ origin: string; requestId: string; review: PublicReview }>;
export type PaymentFrameOptions = {
  frame: HTMLIFrameElement;
  expectedOrigin: string;
  session: CheckoutSession;
  journal: PaymentJournal;
  confirmPayment: (payment: PaymentApproval, signal: AbortSignal) => boolean | Promise<boolean>;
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
export function attachPaymentFrame({ frame, expectedOrigin, session, confirmPayment, journal, signal: hostSignal, onClose }: PaymentFrameOptions): () => void {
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

  async function pay(requestId: string, intent: Intent): Promise<PaymentRequestStatus> {
    const key = keyFor(requestId);
    const fingerprint = await paymentFingerprint(intent);
    const prior = await journal.get(key);
    check();
    if (prior) {
      if (prior.fingerprint !== fingerprint) throw new PaymentHostError('conflict');
      return statusOf(session, prior);
    }

    const review = await session.prepareSend({ ...intent, reusePendingProposal: false });
    try {
      check();
      if (review.kind !== 'send' || review.visibility !== 'public' || review.amount !== intent.amount ||
          review.operation.accountId !== session.id || review.operation.network !== 'testnet') throw new PaymentHostError('invalid_request');
      if (!await journal.reserve(key, fingerprint, review.operation)) {
        const winner = await journal.get(key);
        check();
        if (winner?.fingerprint !== fingerprint) throw new PaymentHostError('conflict');
        return statusOf(session, winner);
      }
      check();
      const approve = await whileActive(signal, () => confirmPayment(Object.freeze({ origin, requestId, review }), signal));
      check();
      if (approve !== true) {
        await journal.markDenied(key, review.id);
        return { status: 'denied' };
      }
      try { await session.authorize(review.id, signal); }
      catch {
        check();
        // The original approval or proof may have reached its destination. Only consult its saved handle.
      }
      check();
      return savedStatus(key);
    } finally { session.cancelReview(review.id); }
  }

  function requestPayment(requestId: string, transaction: unknown) {
    const intent = readDappPayment(transaction, session);
    if (!intent) throw new PaymentHostError('invalid_request');
    if (active) {
      if (active.requestId !== requestId) throw new PaymentHostError('busy');
      if (active.intent.to !== intent.to || active.intent.faucetId !== intent.faucetId || active.intent.amount !== intent.amount) {
        throw new PaymentHostError('conflict');
      }
      return active.result;
    }
    const result = pay(requestId, intent).finally(() => { active = undefined; });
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
      response = paymentReply(message, status);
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
