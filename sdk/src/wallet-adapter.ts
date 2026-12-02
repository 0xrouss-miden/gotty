import type { MidenConsumeTransaction, MidenSendTransaction, MidenTransaction, TransactionOutput, TransactionType, WalletName } from '@miden-sdk/miden-wallet-adapter-base';
// Version 0.17.8 publishes a bundler entry but no Node entry. These modules also work during SSR.
import { BaseWalletAdapter, WalletReadyState } from '@miden-sdk/miden-wallet-adapter-base/dist/adapter.js';
import { WalletConnectionError, WalletError, WalletNotConnectedError, WalletNotReadyError, WalletPrivateDataPermissionError, WalletTransactionError } from '@miden-sdk/miden-wallet-adapter-base/dist/errors.js';
import { AllowedPrivateData, PrivateDataPermission, WalletAdapterNetwork } from '@miden-sdk/miden-wallet-adapter-base/dist/types.js';
import { accountIdHex } from './dapp/account-id.ts';
import { connectPaymentHost, type ConnectedPaymentHost, type PersistPrivatePayment, type PrivateClaimHostConnection, type PrivateSendHostConnection, type PublicPaymentOutputHostConnection } from './dapp/client.ts';
import { copyPrivatePayment, copyPublicPayment } from './dapp/payment.ts';
import { canonicalFeatures, isPaymentRequestId, isWordId, paymentOrigin, PaymentHostError, type PaymentFeature, type PaymentRequestStatus, type RequestedFeatures } from './dapp/protocol.ts';
import { copyPrivateConsume } from './dapp/swap.ts';
import { createReadDeadline, whileActive } from './lifetime.ts';
import { deserializePaymentOutput } from './wallet-output.ts';

export type { PaymentRequestStatus } from './dapp/protocol.ts';
type SendPayload<V extends 'public' | 'private'> = Readonly<MidenSendTransaction & { noteType: V; recallBlocks?: undefined }>;
type SendTransaction<V extends 'public' | 'private'> = {
  readonly type: TransactionType.Send;
  readonly payload: SendPayload<V>;
};
export type GottyPaymentTransaction = SendTransaction<'public'>;
export type GottyPrivatePaymentTransaction = SendTransaction<'private'>;
export type GottyPaymentInvoice = Readonly<{ requestId: string; transaction: MidenTransaction }>;
type FindInvoice = (txHash: string, payer: string, signal: AbortSignal) =>
  GottyPaymentInvoice | undefined | Promise<GottyPaymentInvoice | undefined>;
/** The app's payout locator. Account and faucet IDs use canonical hex and the amount is in base units. */
export type GottyPrivateClaim = Readonly<{ accountId: string; noteId: string; faucetId: string; amount: number }>;
type ReserveClaim = (claim: GottyPrivateClaim, signal: AbortSignal) => string | Promise<string>;
type ReservePrivatePayment = (transaction: GottyPrivatePaymentTransaction, signal: AbortSignal) => string | Promise<string>;
type AdapterConnection = ConnectedPaymentHost & Partial<Pick<PublicPaymentOutputHostConnection, 'getPublicPaymentOutput'>> &
  Partial<Pick<PrivateClaimHostConnection, 'requestPrivateClaim'>> &
  Partial<Pick<PrivateSendHostConnection, 'requestPrivatePayment' | 'receivePrivatePayment'>>;
export type GottyWalletAdapterOptions = {
  hostOrigin: string;
  /** Persist or recover this invoice's ID before returning it. Distinct purchases can have identical terms. */
  getRequestId(transaction: GottyPaymentTransaction, signal: AbortSignal): string | Promise<string>;
  /** Offer waitForTransaction for this merchant's public invoices, including after reload. */
  publicPaymentOutput?: { findInvoice: FindInvoice };
  /** Offer requestConsume for a private P2ID payout supplied by the app. Persist its own request ID before returning. */
  privateP2idClaim?: { getRequestId: ReserveClaim };
  /** Fund a private P2ID for this merchant's pinned recipient. Reserve a separate ID for each purchase. */
  privateP2idSend?: { recipientId: string; getRequestId: ReservePrivatePayment };
};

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

function invoiceTransaction<V extends 'public' | 'private'>(
  payment: { type: 'send'; payload: SendPayload<V> } | undefined, payer: string,
): SendTransaction<V> {
  if (!payment || accountIdHex(payment.payload.senderAddress) !== accountIdHex(payer)) throw new PaymentHostError('invalid_request');
  accountIdHex(payment.payload.recipientAddress);
  accountIdHex(payment.payload.faucetId);
  return Object.freeze({ type: payment.type as TransactionType.Send, payload: Object.freeze({ ...payment.payload, senderAddress: payer }) });
}

function asWalletError(error: unknown, Type: typeof WalletError) {
  return error instanceof WalletError ? error : new Type(error instanceof Error ? error.message : 'The wallet request failed.', error);
}

/** Payment and payout requests for a Miden dapp embedded in its configured EVM wallet host. */
export class GottyWalletAdapter extends BaseWalletAdapter<'Gotty'> {
  readonly name = 'Gotty' as WalletName<'Gotty'>;
  readonly icon: string = 'data:image/svg+xml,%3Csvg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"%3E%3Crect width="32" height="32" rx="6" fill="%23171919"/%3E%3Cpath d="M22 10a9 9 0 1 0 1 11v-6h-8v4h4v1a5 5 0 1 1 0-7z" fill="white"/%3E%3C/svg%3E';
  readonly publicKey = null;
  readonly supportedTransactionVersions = null;
  // The official WalletProvider discovers optional operations using the `in` operator.
  declare readonly waitForTransaction?: (txHash: string, timeout?: number) => Promise<TransactionOutput>;
  declare readonly requestConsume?: (transaction: MidenConsumeTransaction) => Promise<string>;
  /** Request a funded purchase's original file. Call from an explicit delivery action and save it before acknowledging. */
  declare readonly receivePrivatePayment?: PrivateSendHostConnection['receivePrivatePayment'];
  readonly #hostOrigin: string;
  #getRequestId: GottyWalletAdapterOptions['getRequestId'];
  readonly #findInvoice?: FindInvoice;
  readonly #reserveClaim?: ReserveClaim;
  readonly #privateSend?: { recipientId: string; reserve: ReservePrivatePayment };
  readonly #requiredFeatures?: RequestedFeatures;
  readonly #includedInvoices = new Map<string, GottyPaymentInvoice>();
  #opening?: { controller: AbortController; result: Promise<void> };
  #connection?: AdapterConnection;
  #restore?: AbortController;

  constructor({ hostOrigin, getRequestId, publicPaymentOutput, privateP2idClaim, privateP2idSend }: GottyWalletAdapterOptions) {
    super();
    this.#hostOrigin = paymentOrigin(hostOrigin);
    if (typeof getRequestId !== 'function') throw new TypeError('Provide a durable invoice request ID callback.');
    this.#getRequestId = getRequestId;
    const features: PaymentFeature[] = [];
    if (publicPaymentOutput !== undefined) {
      if (typeof publicPaymentOutput?.findInvoice !== 'function') throw new TypeError('Provide a lookup for the original public invoice.');
      this.#findInvoice = publicPaymentOutput.findInvoice.bind(publicPaymentOutput);
      features.push('publicPaymentOutput');
      this.waitForTransaction = (txHash, timeout) => this.#waitForTransaction(txHash, timeout);
    }
    if (privateP2idClaim !== undefined) {
      if (typeof privateP2idClaim?.getRequestId !== 'function') throw new TypeError('Provide a durable payout request ID callback.');
      this.#reserveClaim = privateP2idClaim.getRequestId.bind(privateP2idClaim);
      features.push('privateP2idClaim');
      this.requestConsume = transaction => this.#transact({ type: 'consume', payload: transaction });
    }
    if (privateP2idSend !== undefined) {
      if (typeof privateP2idSend?.getRequestId !== 'function') throw new TypeError('Provide a durable private purchase request ID callback.');
      this.#privateSend = { recipientId: accountIdHex(privateP2idSend.recipientId), reserve: privateP2idSend.getRequestId.bind(privateP2idSend) };
      features.push('privateP2idSend');
      this.receivePrivatePayment = (id, persistOriginal) => this.#receivePrivatePayment(id, persistOriginal);
    }
    this.#requiredFeatures = canonicalFeatures(features);
  }

  get url() { return this.#hostOrigin; }
  get readyState() {
    if (typeof window === 'undefined' || window.parent === window || window.origin === 'null') return WalletReadyState.Unsupported;
    try {
      return paymentOrigin(window.location.origin) !== this.#hostOrigin ? WalletReadyState.Loadable : WalletReadyState.Unsupported;
    } catch {
      return WalletReadyState.Unsupported;
    }
  }
  get address() { return this.#connection?.address ?? null; }
  get connecting() { return !!this.#opening && !this.#connection; }

  async connect(permission: PrivateDataPermission, network: WalletAdapterNetwork, allowed = AllowedPrivateData.None): Promise<void> {
    if (this.readyState !== WalletReadyState.Loadable) throw this.#report(new WalletNotReadyError('Open this dApp inside its configured payment host.'));
    if (network !== WalletAdapterNetwork.Testnet) throw this.#report(new WalletConnectionError('Select Miden Testnet.'));
    if (permission !== PrivateDataPermission.UponRequest || allowed !== AllowedPrivateData.None) {
      throw this.#report(new WalletPrivateDataPermissionError('Use UponRequest and AllowedPrivateData.None to share the selected address.'));
    }
    if (this.#connection) return;
    if (!this.#opening) {
      this.#restore?.abort();
      this.#restore = undefined;
      const controller = new AbortController();
      this.#opening = { controller, result: this.#open(controller) };
    }
    await this.#opening.result;
  }

  async #open(controller: AbortController): Promise<void> {
    let opened: ConnectedPaymentHost | undefined;
    const hide = (event: PageTransitionEvent) => {
      if (event.persisted && opened && this.#connection === opened) this.#notifyOnRestore();
    };
    // Observe the live grant before the payment client closes it on pagehide.
    window.addEventListener('pagehide', hide);
    try {
      const options = { hostOrigin: this.#hostOrigin, signal: controller.signal };
      const connection = this.#requiredFeatures
        ? await connectPaymentHost({ ...options, requiredFeatures: this.#requiredFeatures, expectedRecipientId: this.#privateSend?.recipientId })
        : await connectPaymentHost(options);
      opened = connection;
      controller.signal.throwIfAborted();
      connection.signal.throwIfAborted();
      accountIdHex(connection.address);
      this.#connection = connection;
      connection.signal.addEventListener('abort', () => {
        window.removeEventListener('pagehide', hide);
        if (this.#connection === connection) {
          this.#connection = undefined;
          this.#includedInvoices.clear();
          this.emit('disconnect');
        }
      }, { once: true });
      this.emit('connect', connection.address, AllowedPrivateData.None);
    } catch (reason) {
      window.removeEventListener('pagehide', hide);
      opened?.close();
      const error = asWalletError(reason, WalletConnectionError);
      if (!controller.signal.aborted) this.#report(error);
      throw error;
    } finally {
      if (this.#opening?.controller === controller) this.#opening = undefined;
    }
  }

  #notifyOnRestore(): void {
    const restore = new AbortController();
    this.#restore = restore;
    window.addEventListener('pageshow', event => {
      // WalletProvider ignores disconnect while parked and clears that flag in its own pageshow handler.
      queueMicrotask(() => {
        if (this.#restore !== restore) return;
        this.#restore = undefined;
        if (event.persisted) this.emit('disconnect');
      });
    }, { once: true, signal: restore.signal });
  }

  async disconnect(): Promise<void> {
    const opening = this.#opening;
    this.#opening = undefined;
    opening?.controller.abort(new PaymentHostError('disconnected'));
    this.#connection?.close();
  }

  requestSend(transaction: MidenSendTransaction): Promise<string> {
    return this.#transact({ type: 'send', payload: transaction });
  }
  requestTransaction(transaction: MidenTransaction): Promise<string> {
    return this.#transact(transaction);
  }

  #order(connection: AdapterConnection, transaction: unknown) {
    if (typeof transaction === 'object' && transaction !== null && 'type' in transaction && transaction.type === 'consume') {
      const reserve = this.#reserveClaim;
      const request = connection.requestPrivateClaim;
      if (!reserve || !request) throw new PaymentHostError('unsupported_feature');
      const claim = copyPrivateConsume(transaction);
      if (!claim) throw new PaymentHostError('invalid_request');
      const { noteId, faucetId, amount } = claim.payload;
      const terms = Object.freeze({ accountId: accountIdHex(connection.address), faucetId: accountIdHex(faucetId), noteId, amount });
      return { reserve: () => reserve(terms, connection.signal), submit: (id: string) => request(id, claim) };
    }
    const send = this.#privateSend;
    const privatePayment = send && copyPrivatePayment(transaction);
    if (privatePayment) {
      const request = connection.requestPrivatePayment;
      if (!request) throw new PaymentHostError('unsupported_feature');
      const invoice = invoiceTransaction(privatePayment, connection.address);
      if (accountIdHex(invoice.payload.recipientAddress) !== send.recipientId) throw new PaymentHostError('invalid_request');
      return { reserve: () => send.reserve(invoice, connection.signal), submit: (id: string) => request(id, invoice) };
    }
    const invoice = invoiceTransaction(copyPublicPayment(transaction), connection.address);
    return { invoice, reserve: () => this.#getRequestId(invoice, connection.signal),
      submit: (id: string) => connection.requestPayment(id, invoice) };
  }

  async #transact(transaction: unknown): Promise<string> {
    const connection = this.#requireConnection();
    try {
      const order = this.#order(connection, transaction);
      let id: string;
      try {
        id = await whileActive(connection.signal, order.reserve);
      } catch (cause) {
        const message = cause instanceof Error && !(cause instanceof WalletError) ? cause.message : 'The app could not reserve this request.';
        throw new WalletTransactionError(message, cause);
      }
      connection.signal.throwIfAborted();
      if (!isPaymentRequestId(id)) throw new PaymentHostError('invalid_request');
      let result: PaymentRequestStatus;
      try {
        result = await order.submit(id);
        connection.signal.throwIfAborted();
      } catch (error) {
        if (connection.signal.aborted || (error instanceof PaymentHostError && error.code === 'unavailable')) {
          throw new GottyPaymentStatusError(id, 'unknown', error);
        }
        if (error instanceof PaymentHostError) {
          if (error.code === 'denied') throw new GottyPaymentStatusError(id, 'denied', error);
          if (error.code === 'note_unavailable') throw new GottyPrivateClaimUnavailableError(id);
        }
        throw error;
      }
      if (result.status !== 'included') throw new GottyPaymentStatusError(id, result.status);
      if (this.#findInvoice && order.invoice) this.#includedInvoices.set(result.txId.toLowerCase(), { requestId: id, transaction: order.invoice });
      return result.txId;
    } catch (reason) {
      const error = asWalletError(reason, WalletTransactionError);
      if (this.#connection === connection) this.#report(error);
      throw error;
    }
  }

  /** Read the original invoice under the connected account and host grant. This method never requests payment. */
  async getPaymentStatus(requestId: string): Promise<PaymentRequestStatus> {
    const connection = this.#requireConnection();
    const status = await connection.getPaymentStatus(requestId);
    connection.signal.throwIfAborted();
    return status;
  }

  async #receivePrivatePayment(requestId: string, persistOriginal: PersistPrivatePayment) {
    const connection = this.#requireConnection();
    if (!connection.receivePrivatePayment) throw new PaymentHostError('unsupported_feature');
    if (typeof persistOriginal !== 'function') throw new PaymentHostError('invalid_request');
    const status = await connection.receivePrivatePayment(requestId, async (file, signal) => {
      try { await persistOriginal(file, signal); }
      catch (cause) { throw new WalletTransactionError('The merchant could not save the private note.', cause); }
    });
    connection.signal.throwIfAborted();
    return status;
  }

  async #waitForTransaction(txId: string, timeout = 60_000): Promise<TransactionOutput> {
    const connection = this.#requireConnection();
    const hash = typeof txId === 'string' ? txId.toLowerCase() : undefined;
    if (!isWordId(hash)) throw this.#report(new WalletTransactionError('Supply a Miden transaction ID.'));
    if (!Number.isInteger(timeout) || timeout < 0 || timeout > 0x7fffffff) throw this.#report(new WalletTransactionError('Supply a valid timeout in milliseconds.'));
    const lookup = this.#findInvoice;
    const readOutput = connection.getPublicPaymentOutput?.bind(connection);
    if (!lookup || !readOutput) throw this.#report(new GottyPaymentOutputError(hash, 'unavailable'));
    if (timeout === 0) throw this.#report(new GottyPaymentOutputError(hash, 'timeout'));
    const deadline = createReadDeadline(timeout, new GottyPaymentOutputError(hash, 'timeout'));
    const signal = AbortSignal.any([connection.signal, deadline.signal]);
    const check = () => {
      deadline.check();
      signal.throwIfAborted();
    };
    try {
      const invoice = this.#includedInvoices.get(hash) ?? await whileActive(signal, () => lookup(hash, connection.address, signal));
      check();
      const requestId = invoice?.requestId;
      if (!invoice || !isPaymentRequestId(requestId)) throw new GottyPaymentOutputError(hash, 'unavailable');
      const transaction = invoiceTransaction(copyPublicPayment(invoice.transaction), connection.address);
      check();
      const output = await whileActive(signal, () => readOutput(requestId, hash, transaction, signal));
      check();
      if (!output || output.txId !== hash) throw new GottyPaymentOutputError(hash, 'unavailable');
      const payment = transaction.payload;
      const note = await deserializePaymentOutput(output, { payer: accountIdHex(connection.address),
        recipient: accountIdHex(payment.recipientAddress), faucet: accountIdHex(payment.faucetId), amount: BigInt(payment.amount) }, signal, check);
      try {
        check();
        return { txHash: hash, outputNotes: [note] };
      } catch (error) {
        note.free();
        throw error;
      }
    } catch (cause) {
      let state: GottyPaymentOutputError['reason'] = 'unavailable';
      if (connection.signal.aborted) {
        state = 'disconnected';
      } else {
        try { deadline.check(); } catch { state = 'timeout'; }
      }
      const error = new GottyPaymentOutputError(hash, state, cause);
      if (this.#connection === connection) this.#report(error);
      throw error;
    } finally { deadline.clear(); }
  }

  #requireConnection(): AdapterConnection {
    if (!this.#connection) throw this.#report(new WalletNotConnectedError('Connect to the payment host first.'));
    return this.#connection;
  }

  #report(error: WalletError) {
    this.emit('error', error);
    return error;
  }
}
