import { AccountConflictError } from '../miden/errors.ts';
import { checkoutOrders, type CheckoutOptions } from './orders.ts';
import { PaymentHostError, paymentDisconnect, paymentError, paymentOrigin, paymentReply, privateAckReply, privateFeatures, privateFileReply, readPaymentRequest,
  type PaymentRequestFrame, type PaymentRequestStatus, type PrivateFeatures } from './protocol.ts';

export type { PaymentApproval, RequestedPayment, PrivateSwapFillPermission, RequestedSwapDisclosure, SwapFillApproval,
  PrivateClaimApproval, RequestedClaimDisclosure, PrivateClaimPermission } from './orders.ts';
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
  let connection: { nonce: string; version: 1 | 2; features?: PrivateFeatures } | undefined;
  let closed = false;
  const orders = checkoutOrders(options, origin, signal, check);

  const supported = { privateSwapFill: orders.supportsSwap, privateP2idClaim: orders.supportsPrivateClaim, privateP2idSend: orders.supportsPrivateSend };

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

  type OrderMessage = Extract<PaymentRequestFrame, { requestId: string }>;
  async function handle(message: OrderMessage, features: readonly string[]) {
    function requireFeature(feature: keyof typeof supported) {
      if (!features.includes(feature)) throw new PaymentHostError('unsupported_feature');
    }
    let status: PaymentRequestStatus;
    switch (message.method) {
      case 'getPrivatePaymentFile':
        requireFeature('privateP2idSend');
        return privateFileReply(message, await orders.getPrivatePaymentFile(message.requestId));
      case 'ackPrivatePaymentFile':
        requireFeature('privateP2idSend');
        return privateAckReply(message, await orders.acknowledgePrivatePayment(message.requestId, message.noteId, message.digest));
      case 'requestPrivatePayment':
        requireFeature('privateP2idSend');
        status = await orders.requestPrivatePayment(message.requestId, message.transaction);
        break;
      case 'requestPrivateClaim':
        requireFeature('privateP2idClaim');
        status = await orders.requestPrivateClaim(message.requestId, message.transaction);
        break;
      case 'requestSwapFill':
        requireFeature('privateSwapFill');
        status = await orders.requestSwapFill(message.requestId, message.transaction);
        break;
      case 'requestPayment':
        status = await orders.requestPayment(message.requestId, message.transaction);
        break;
      case 'getPaymentStatus':
        status = await orders.getStatus(message.requestId, features);
        break;
    }
    // A wallet wrapper may report a malformed receipt after authorizing a real payment.
    try { return paymentReply(message, status); }
    catch { return paymentError(message, 'unavailable'); }
  }

  async function respond(message: OrderMessage, features: readonly string[]) {
    let response;
    try {
      check();
      response = await handle(message, features);
    } catch (error) {
      const code = error instanceof PaymentHostError ? error.code : error instanceof AccountConflictError ? 'busy' : 'unavailable';
      try { response = paymentError(message, code); }
      catch { response = paymentError(message, 'unavailable'); }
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
      const features = message.version === 2 ? privateFeatures(message.requiredFeatures) : undefined;
      if (message.version === 2 && (!features || (connection && connection.features !== features) ||
          features.some(feature => !supported[feature]()))) {
        peer?.postMessage(paymentError(message, 'unsupported_feature'), origin);
        return;
      }
      connection = { nonce: message.nonce, version: message.version, features };
      const account = { network: 'testnet', address: session.address } as const;
      peer?.postMessage(paymentReply(message, features ? { ...account, features } : account), origin);
    } else if (connection?.nonce === message.nonce && connection.version === message.version) {
      if (message.method === 'disconnect') close();
      else if ('requestId' in message) void respond(message, connection.features ?? []);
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
