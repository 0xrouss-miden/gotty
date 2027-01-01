import type { MidenNetworkName } from '../miden/deployment.ts';
import { accountIdHex } from './account-id.ts';
import type { ProvingMode } from '../miden/proving/policy.ts';
import { createReadDeadline, whileActive } from '../lifetime.ts';
import { assetReads, type AssetReader, type FungibleAssetsPermission } from './assets.ts';
import { AccountConflictError } from '../miden/errors.ts';
import { notify } from '../notifications.ts';
import { checkoutOrders } from './checkout.ts';
import type { CheckoutOptions } from './permissions.ts';
import { PAYMENT_REQUEST_TIMEOUT, PaymentHostError, canonicalFeatures, paymentDisconnect, paymentError, paymentOrigin, paymentProtocol, paymentReply, sessionScope,
  privateAckReply, privateFileReply, publicOutputReply, readPaymentRequest, type GrantedFeatures, type PaymentRequestFrame, type PaymentRequestStatus } from './protocol.ts';

type FrameOptions = {
  frame: HTMLIFrameElement;
  expectedOrigin: string;
  /** A grant predating explicit network selection can authorize Testnet only. */
  network?: MidenNetworkName;
  signal: AbortSignal;
  onClose?: () => void;
};

export type PaymentFrameOptions<Mode extends ProvingMode = 'remote'> = FrameOptions & CheckoutOptions<Mode> & {
  session: CheckoutOptions<Mode>['session'] & { getFungibleBalances?: AssetReader };
  fungibleAssets?: FungibleAssetsPermission;
};
/** Authorize only consented fungible reads without granting access to any checkout orders. */
export type FungibleAssetsFrameOptions = FrameOptions & {
  session: Pick<CheckoutOptions['session'], 'address' | 'id' | 'network' | 'genesisCommitment' | 'signal'> & { getFungibleBalances: AssetReader };
  fungibleAssets: FungibleAssetsPermission;
  journal?: never;
  reviewRequest?: never;
  confirmPayment?: never;
};

const frameGrants = new WeakMap<HTMLIFrameElement, () => void>();

/** Call from the wallet host after the user chooses to share this address with this loaded frame. */
export function attachPaymentFrame<Mode extends ProvingMode = 'remote'>(options: PaymentFrameOptions<Mode>): () => void;
export function attachPaymentFrame(options: FungibleAssetsFrameOptions): () => void;
export function attachPaymentFrame<Mode extends ProvingMode = 'remote'>(options: PaymentFrameOptions<Mode> | FungibleAssetsFrameOptions): () => void;
export function attachPaymentFrame<Mode extends ProvingMode = 'remote'>(options: PaymentFrameOptions<Mode> | FungibleAssetsFrameOptions): () => void {
  const { frame, expectedOrigin, network = 'testnet', session, signal: hostSignal, onClose } = options;
  const origin = paymentOrigin(expectedOrigin);
  const peer = frame.contentWindow;
  if (!peer || !frame.isConnected || frame.ownerDocument.defaultView !== window || window.top !== window ||
      origin === window.location.origin) throw new PaymentHostError('invalid_request');
  const lifetime = new AbortController();
  const selectedSession = session.signal, selectedId = session.id, selectedAddress = session.address;
  const selectedNetwork = session.network, genesisCommitment = session.genesisCommitment;
  const tokenId = 'tokenId' in session ? session.tokenId : undefined;
  const scope = sessionScope({ network: selectedNetwork, genesisCommitment });
  const protocol = paymentProtocol(network);
  if (scope.network !== network || accountIdHex(selectedAddress, network) !== selectedId) {
    throw new PaymentHostError('invalid_request');
  }
  function selected() {
    return session.network === selectedNetwork && session.genesisCommitment === genesisCommitment &&
      ('tokenId' in session ? session.tokenId : undefined) === tokenId && session.id === selectedId && session.address === selectedAddress && session.signal === selectedSession;
  }
  const signal = AbortSignal.any([hostSignal, selectedSession, lifetime.signal]);
  signal.throwIfAborted();
  frameGrants.get(frame)?.();
  // Closing a grant can synchronously select another wallet or attach its replacement.
  signal.throwIfAborted();
  if (!frame.isConnected || frame.contentWindow !== peer || !selected() || frameGrants.has(frame)) throw new PaymentHostError('disconnected');
  const outputReads = new Map<string, { requestId: string; txId: string; controller: AbortController }>();
  let connection: { nonce: string; version: 1 | 2; features?: GrantedFeatures; expectedRecipientId?: string } | undefined;
  let closed = false;
  let declinedUnpinned = false;
  const orders = options.journal && checkoutOrders(options, origin, signal, check);
  const permission = options.fungibleAssets;
  const balances = assetReads(Object.freeze({ origin, accountId: selectedId, address: selectedAddress, ...scope }),
    permission, permission && session.getFungibleBalances?.bind(session), selectedSession, signal, check);
  const supported = { privateSwapFill: orders?.supportsSwap, privateP2idClaim: orders?.supportsPrivateClaim,
    privateP2idSend: orders?.supportsPrivateSend, publicPaymentOutput: orders?.supportsPublicPaymentOutput, fungibleAssets: () => balances.enabled };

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
    try { if (connection) peer?.postMessage(paymentDisconnect(connection.nonce, connection.version, protocol), origin); }
    finally { if (onClose) notify(onClose); }
  }
  function check() {
    if (!frame.isConnected || frame.contentWindow !== peer || !selected()) close();
    signal.throwIfAborted();
  }

  type OutputRead = Extract<PaymentRequestFrame, { method: 'getPublicPaymentOutput' }>;
  type OrderMessage = Exclude<Extract<PaymentRequestFrame, { requestId: string }>, { method: 'getPublicPaymentOutput' | 'cancelPublicPaymentOutput' }>;

  async function respondOutput(message: OutputRead) {
    if (!orders || outputReads.has(message.messageId)) return;
    if (outputReads.size >= 8) { peer?.postMessage(paymentError(message, 'unavailable'), origin); return; }
    const controller = new AbortController();
    const deadline = createReadDeadline(PAYMENT_REQUEST_TIMEOUT, new PaymentHostError('unavailable'));
    const readSignal = AbortSignal.any([signal, controller.signal, deadline.signal]);
    function checkRead() {
      check();
      readSignal.throwIfAborted();
      deadline.check();
    }
    outputReads.set(message.messageId, { requestId: message.requestId, txId: message.txId, controller });
    try {
      const result = await whileActive(readSignal, () =>
        orders.getPublicPaymentOutput(message.requestId, message.txId, message.transaction, readSignal, checkRead));
      const reply = publicOutputReply(message, result);
      checkRead();
      peer?.postMessage(reply, origin);
    } catch (error) {
      // Navigation, grant revocation and explicit cancellation suppress even a late error response.
      if (signal.aborted || controller.signal.aborted) return;
      try { check(); } catch { return; }
      let code: 'invalid_request' | 'unavailable' = error instanceof PaymentHostError && error.code === 'invalid_request' ? error.code : 'unavailable';
      try { deadline.check(); } catch { code = 'unavailable'; }
      peer?.postMessage(paymentError(message, code), origin);
    } finally {
      deadline.clear();
      outputReads.delete(message.messageId);
    }
  }
  async function handle(message: OrderMessage, features: readonly string[]) {
    if (!orders) throw new PaymentHostError('unsupported_feature');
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
    try { check(); } catch { return; }
    if (connection?.nonce === message.nonce && connection.version === message.version) peer?.postMessage(response, origin);
  }

  function onMessage(event: MessageEvent) {
    if (closed || signal.aborted || !event.isTrusted || event.source !== peer || event.origin !== origin ||
        !frame.isConnected || frame.contentWindow !== peer) return;
    if (!selected()) { close(); return; }
    const message = readPaymentRequest(event.data);
    if (!message) return;
    if (message.protocol !== protocol) {
      if (message.method === 'connect') peer?.postMessage(paymentError(message, 'denied'), origin);
      return;
    }
    if (message.method === 'connect') {
      if (message.version === 1 && !orders) { peer?.postMessage(paymentError(message, 'denied'), origin); return; }
      if (connection && (message.nonce !== connection.nonce || message.version !== connection.version)) return;
      const features = message.version === 2 ? canonicalFeatures(message.requiredFeatures) : undefined;
      const pin = message.version === 2 ? message.expectedRecipientId : undefined;
      const changed = connection ? connection.features !== features || connection.expectedRecipientId !== pin
        : declinedUnpinned && pin !== undefined;
      if (message.version === 2 && (!features || changed || features.some(feature => !supported[feature]?.()) ||
          (pin !== undefined && !orders?.matchesPrivateRecipient(pin)))) {
        try { peer?.postMessage(paymentError(message, 'unsupported_feature'), origin); }
        finally {
          // Only a new host grant may switch between legacy and pinned negotiation after a refusal.
          if (pin !== undefined || connection?.expectedRecipientId !== undefined) close();
          else if (!connection) declinedUnpinned = true;
        }
        return;
      }
      connection = { nonce: message.nonce, version: message.version, features, expectedRecipientId: pin };
      const account = { ...scope, address: selectedAddress } as const;
      peer?.postMessage(paymentReply(message, features ? { ...account, features, ...(pin !== undefined && { expectedRecipientId: pin }) } : account), origin);
    } else if (connection?.nonce === message.nonce && connection.version === message.version) {
      if (message.method === 'requestAssets') {
        if (event.ports?.length === 1) void balances.respond(message, event.ports[0], connection.features?.some(feature => feature === 'fungibleAssets') === true);
      } else if (message.method === 'disconnect') close();
      else if (message.method === 'cancelPublicPaymentOutput') {
        const read = outputReads.get(message.messageId);
        if (read?.requestId === message.requestId && read.txId === message.txId) read.controller.abort();
      } else if (message.method === 'getPublicPaymentOutput') {
        if (connection.features?.some(feature => feature === 'publicPaymentOutput')) void respondOutput(message);
        else peer?.postMessage(paymentError(message, 'unsupported_feature'), origin);
      } else if ('requestId' in message) void respond(message, connection.features ?? []);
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
