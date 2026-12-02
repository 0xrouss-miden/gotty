import { AccountConflictError } from '../miden/errors.ts';
import { checkoutOrders, type CheckoutOptions } from './orders.ts';
import { PaymentHostError, paymentDisconnect, paymentError, paymentOrigin, paymentReply, privateSwapFeatures, readPaymentRequest,
  type PaymentRequestFrame, type PaymentRequestStatus } from './protocol.ts';

export type { PaymentApproval, RequestedPayment, PrivateSwapFillPermission, RequestedSwapDisclosure, SwapFillApproval } from './orders.ts';
export type PaymentFrameOptions = CheckoutOptions & {
  frame: HTMLIFrameElement;
  expectedOrigin: string;
  signal: AbortSignal;
  onClose?: () => void;
};

const frameGrants = new WeakMap<HTMLIFrameElement, () => void>();

/** Call from the wallet host after the user chooses to share this address with this loaded frame. */
export function attachPaymentFrame(options: PaymentFrameOptions): () => void {
  const { frame, expectedOrigin, session, signal: hostSignal, onClose } = options;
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
  let connection: { nonce: string; version: 1 | 2 } | undefined;
  let closed = false;
  const orders = checkoutOrders(options, origin, signal, check);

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
    try { if (connection) peer?.postMessage(paymentDisconnect(connection.nonce, connection.version), origin); }
    finally { onClose?.(); }
  }
  function check() {
    if (!frame.isConnected || frame.contentWindow !== peer) close();
    signal.throwIfAborted();
  }

  async function respond(message: Extract<PaymentRequestFrame, { requestId: string }>) {
    let response;
    try {
      check();
      let status: PaymentRequestStatus;
      if (message.method === 'requestPayment') status = await orders.requestPayment(message.requestId, message.transaction);
      else if (message.method === 'requestSwapFill') status = await orders.requestSwapFill(message.requestId, message.transaction);
      else status = await orders.getStatus(message.requestId, message.version === 2);
      // An unreadable receipt after signing is inconclusive, even if a custom host returned invalid fields.
      try { response = paymentReply(message, status); }
      catch { response = paymentError(message, 'unavailable'); }
    } catch (error) {
      const code = error instanceof PaymentHostError ? error.code : error instanceof AccountConflictError ? 'busy' : 'unavailable';
      response = paymentError(message, code);
    }
    if (!signal.aborted && frame.isConnected && frame.contentWindow === peer && connection?.nonce === message.nonce && connection.version === message.version) peer?.postMessage(response, origin);
  }

  function onMessage(event: MessageEvent) {
    if (closed || signal.aborted || !event.isTrusted || event.source !== peer || event.origin !== origin ||
        !frame.isConnected || frame.contentWindow !== peer) return;
    const message = readPaymentRequest(event.data);
    if (!message) return;
    if (message.method === 'connect') {
      if (connection && (message.nonce !== connection.nonce || message.version !== connection.version)) return;
      if (message.version === 2 && !orders.supportsSwap()) {
        peer?.postMessage(paymentError(message, 'unsupported_feature'), origin);
        return;
      }
      connection = { nonce: message.nonce, version: message.version };
      const account = { network: 'testnet', address: session.address } as const;
      peer?.postMessage(paymentReply(message, message.version === 2 ? { ...account, features: privateSwapFeatures } : account), origin);
    } else if (connection?.nonce === message.nonce && connection.version === message.version) {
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
