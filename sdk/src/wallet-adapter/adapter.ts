import type {
  MidenConsumeTransaction, MidenSendTransaction, MidenTransaction, TransactionOutput, TransactionType, WalletName,
} from '@miden-sdk/miden-wallet-adapter-base';
// Version 0.19.0 publishes a bundler entry but no Node entry. These modules also work during SSR.
import { BaseWalletAdapter, WalletReadyState } from '@miden-sdk/miden-wallet-adapter-base/dist/adapter.js';
import {
  WalletConnectionError, WalletError, WalletNotConnectedError, WalletNotReadyError, WalletPrivateDataPermissionError,
  WalletTransactionError,
} from '@miden-sdk/miden-wallet-adapter-base/dist/errors.js';
import {
  AllowedPrivateData, PrivateDataPermission, WalletAdapterNetwork,
} from '@miden-sdk/miden-wallet-adapter-base/dist/types.js';
import { networkScope, type MidenNetworkName, type NetworkScope } from '../miden/deployment.ts';
import { accountIdHex } from '../dapp/account-id.ts';
import {
  connectPaymentHost, type ConnectedPaymentHost, type PersistPrivatePayment, type PrivateSendHostConnection,
} from '../dapp/client.ts';
import { copyPrivatePayment, copyPublicPayment } from '../dapp/payment.ts';
import {
  PaymentHostError, canonicalFeatures, isPaymentRequestId, isWordId, paymentOrigin, type PaymentFeature,
  type PaymentRequestStatus, type RequestedFeatures,
} from '../dapp/protocol.ts';
import { copyPrivateConsume } from '../dapp/swap.ts';
import { createReadDeadline, whileActive } from '../lifetime.ts';
import { notify } from '../notifications.ts';
import { GottyPaymentOutputError, GottyPaymentStatusError, GottyPrivateClaimUnavailableError } from './errors.ts';
import type {
  AdapterConnection, AdapterOptions, FindInvoice, GottyPaymentInvoice, GottyWalletAdapterOptions, PaymentMethod, ReadAssets,
  ReserveClaim, ReservePrivatePayment, SendPayload, SendTransaction,
} from './types.ts';

function invoiceTransaction<V extends 'public' | 'private'>(
  payment: { type: 'send'; payload: SendPayload<V> } | undefined, payer: string, network: MidenNetworkName,
): SendTransaction<V> {
  if (!payment || accountIdHex(payment.payload.senderAddress, network) !== accountIdHex(payer, network)) throw new PaymentHostError('invalid_request');
  accountIdHex(payment.payload.recipientAddress, network);
  accountIdHex(payment.payload.faucetId, network);
  return Object.freeze({ type: payment.type as TransactionType.Send, payload: Object.freeze({ ...payment.payload, senderAddress: payer }) });
}

function asWalletError(error: unknown, Type: typeof WalletError) {
  return error instanceof WalletError ? error : new Type(error instanceof Error ? error.message : 'The wallet request failed.', error);
}

/** Miden dapp permissions for the selected account in its configured EVM wallet host. */
export class GottyWalletAdapter<Options extends AdapterOptions = GottyWalletAdapterOptions> extends BaseWalletAdapter<'Gotty'> {
  readonly name = 'Gotty' as WalletName<'Gotty'>;
  readonly icon: string = 'data:image/svg+xml,%3Csvg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"%3E%3Crect width="32" height="32" rx="6" fill="%23171919"/%3E%3Cpath d="M22 10a9 9 0 1 0 1 11v-6h-8v4h4v1a5 5 0 1 1 0-7z" fill="white"/%3E%3C/svg%3E';
  readonly publicKey = null;
  readonly supportedTransactionVersions = null;
  // The official WalletProvider discovers optional operations using the `in` operator.
  declare readonly requestSend: PaymentMethod<Options, (transaction: MidenSendTransaction) => Promise<string>>;
  declare readonly requestTransaction: PaymentMethod<Options, (transaction: MidenTransaction) => Promise<string>>;
  declare readonly getPaymentStatus: PaymentMethod<Options, (requestId: string) => Promise<PaymentRequestStatus>>;
  declare readonly requestAssets: Options extends { fungibleAssets: true } ? ReadAssets : ReadAssets | undefined;
  declare readonly waitForTransaction?: (txHash: string, timeout?: number) => Promise<TransactionOutput>;
  declare readonly requestConsume?: (transaction: MidenConsumeTransaction) => Promise<string>;
  /** Request a funded purchase's original file. Call from an explicit delivery action and save it before acknowledging. */
  declare readonly receivePrivatePayment?: PrivateSendHostConnection['receivePrivatePayment'];
  readonly #hostOrigin: string;
  readonly #scope: NetworkScope;
  readonly #getRequestId?: GottyWalletAdapterOptions['getRequestId'];
  readonly #findInvoice?: FindInvoice;
  readonly #reserveClaim?: ReserveClaim;
  readonly #privateSend?: { recipientId: string; reserve: ReservePrivatePayment };
  readonly #requiredFeatures?: RequestedFeatures;
  readonly #assetFeatures?: RequestedFeatures;
  readonly #includedInvoices = new Map<string, GottyPaymentInvoice>();
  #opening?: { controller: AbortController; allowed: AllowedPrivateData; result: Promise<void> };
  #connection?: AdapterConnection;
  #restore?: AbortController;

  constructor({ hostOrigin, network = 'testnet', getRequestId, publicPaymentOutput, privateP2idClaim, privateP2idSend, fungibleAssets }: Options) {
    super();
    this.#hostOrigin = paymentOrigin(hostOrigin);
    this.#scope = networkScope(network);
    if (fungibleAssets !== undefined && typeof fungibleAssets !== 'boolean') throw new TypeError('Set fungibleAssets to true to offer balance reads.');
    if (typeof getRequestId === 'function') {
      this.#getRequestId = getRequestId;
      Object.assign(this, {
        requestSend: (transaction: MidenSendTransaction) => this.#transact({ type: 'send', payload: transaction }),
        requestTransaction: (transaction: MidenTransaction) => this.#transact(transaction),
        getPaymentStatus: (id: string) => this.#getPaymentStatus(id),
      });
    } else if (getRequestId !== undefined || !fungibleAssets || publicPaymentOutput || privateP2idClaim || privateP2idSend) {
      throw new TypeError('Provide a durable invoice request ID callback.');
    }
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
      this.#privateSend = { recipientId: accountIdHex(privateP2idSend.recipientId, network), reserve: privateP2idSend.getRequestId.bind(privateP2idSend) };
      features.push('privateP2idSend');
      this.receivePrivatePayment = (id, persistOriginal) => this.#receivePrivatePayment(id, persistOriginal);
    }
    this.#requiredFeatures = canonicalFeatures(features);
    if (fungibleAssets) {
      this.#assetFeatures = canonicalFeatures([...features, 'fungibleAssets']);
      Object.assign(this, { requestAssets: () => this.#readAssets() });
    }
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
    if (network !== this.#scope.network) throw this.#report(new WalletConnectionError(
      this.#scope.network === 'testnet' ? 'Select Miden Testnet.' : 'Select Miden Mainnet.'));
    if (permission !== PrivateDataPermission.UponRequest ||
        (allowed !== AllowedPrivateData.None && !(this.#assetFeatures && allowed === AllowedPrivateData.Assets))) {
      throw this.#report(new WalletPrivateDataPermissionError(this.#assetFeatures
        ? 'Select UponRequest with None for the address or Assets for on-demand fungible balances.'
        : 'Use UponRequest and AllowedPrivateData.None to share the selected address.'));
    }
    const activeAllowed = this.#connection ? (this.#connection.requestAssets ? AllowedPrivateData.Assets : AllowedPrivateData.None) : this.#opening?.allowed;
    if (activeAllowed !== undefined && activeAllowed !== allowed) throw this.#report(new WalletPrivateDataPermissionError('Disconnect before changing the requested permissions.'));
    if (this.#connection) return;
    if (!this.#opening) {
      this.#restore?.abort();
      this.#restore = undefined;
      const controller = new AbortController();
      this.#opening = { controller, allowed, result: this.#open(controller, allowed) };
    }
    await this.#opening.result;
  }

  async #open(controller: AbortController, allowed: AllowedPrivateData): Promise<void> {
    let opened: ConnectedPaymentHost | undefined;
    const hide = (event: PageTransitionEvent) => {
      if (event.persisted && opened && this.#connection === opened) this.#notifyOnRestore();
    };
    // Observe the live grant before the payment client closes it on pagehide.
    window.addEventListener('pagehide', hide);
    try {
      const options = { hostOrigin: this.#hostOrigin, network: this.#scope.network, signal: controller.signal };
      const features = allowed === AllowedPrivateData.Assets ? this.#assetFeatures : this.#requiredFeatures;
      const connection = features
        ? await connectPaymentHost({ ...options, requiredFeatures: features, expectedRecipientId: this.#privateSend?.recipientId })
        : await connectPaymentHost(options);
      opened = connection;
      controller.signal.throwIfAborted();
      connection.signal.throwIfAborted();
      if (connection.network !== this.#scope.network || connection.genesisCommitment !== this.#scope.genesisCommitment) {
        throw new PaymentHostError('invalid_request');
      }
      accountIdHex(connection.address, this.#scope.network);
      this.#connection = connection;
      connection.signal.addEventListener('abort', () => {
        window.removeEventListener('pagehide', hide);
        if (this.#connection === connection) {
          this.#connection = undefined;
          this.#includedInvoices.clear();
          notify(() => { this.emit('disconnect'); });
        }
      }, { once: true });
      notify(() => { this.emit('connect', connection.address, allowed); });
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
        if (event.persisted) notify(() => { this.emit('disconnect'); });
      });
    }, { once: true, signal: restore.signal });
  }

  async disconnect(): Promise<void> {
    const opening = this.#opening;
    this.#opening = undefined;
    opening?.controller.abort(new PaymentHostError('disconnected'));
    this.#connection?.close();
  }

  async #readAssets() {
    const connection = this.#requireConnection();
    try {
      if (!connection.requestAssets) throw new WalletPrivateDataPermissionError('Connect with UponRequest and Assets to request fungible balances.');
      const assets = await connection.requestAssets();
      connection.signal.throwIfAborted();
      return assets;
    } catch (reason) {
      const denied = reason instanceof PaymentHostError && reason.code === 'denied';
      const error = asWalletError(reason, denied ? WalletPrivateDataPermissionError : WalletError);
      if (this.#connection === connection) this.#report(error);
      throw error;
    }
  }

  #order(connection: AdapterConnection, transaction: unknown) {
    if (typeof transaction === 'object' && transaction !== null && 'type' in transaction && transaction.type === 'consume') {
      const reserve = this.#reserveClaim;
      const request = connection.requestPrivateClaim;
      if (!reserve || !request) throw new PaymentHostError('unsupported_feature');
      const claim = copyPrivateConsume(transaction, this.#scope.network);
      if (!claim) throw new PaymentHostError('invalid_request');
      const { noteId, faucetId, amount } = claim.payload;
      const terms = Object.freeze({ accountId: accountIdHex(connection.address, this.#scope.network), faucetId: accountIdHex(faucetId, this.#scope.network), noteId, amount });
      return { reserve: () => reserve(terms, connection.signal, this.#scope), submit: (id: string) => request(id, claim) };
    }
    const send = this.#privateSend;
    const privatePayment = send && copyPrivatePayment(transaction, this.#scope.network);
    if (privatePayment) {
      const request = connection.requestPrivatePayment;
      if (!request) throw new PaymentHostError('unsupported_feature');
      const invoice = invoiceTransaction(privatePayment, connection.address, this.#scope.network);
      if (accountIdHex(invoice.payload.recipientAddress, this.#scope.network) !== send.recipientId) throw new PaymentHostError('invalid_request');
      return { reserve: () => send.reserve(invoice, connection.signal, this.#scope), submit: (id: string) => request(id, invoice) };
    }
    const reserve = this.#getRequestId;
    if (!reserve) throw new PaymentHostError('unsupported_feature');
    const invoice = invoiceTransaction(copyPublicPayment(transaction, this.#scope.network), connection.address, this.#scope.network);
    return { invoice, reserve: () => reserve.call(this, invoice, connection.signal, this.#scope),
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
      if (this.#findInvoice && order.invoice) this.#includedInvoices.set(result.txId.toLowerCase(), { ...this.#scope, requestId: id, transaction: order.invoice });
      return result.txId;
    } catch (reason) {
      const error = asWalletError(reason, WalletTransactionError);
      if (this.#connection === connection) this.#report(error);
      throw error;
    }
  }

  /** Read the original invoice under the connected account and host grant. This method never requests payment. */
  async #getPaymentStatus(requestId: string): Promise<PaymentRequestStatus> {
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
      const invoice = this.#includedInvoices.get(hash) ?? await whileActive(signal, () => lookup(hash, connection.address, signal, this.#scope));
      check();
      const requestId = invoice?.requestId;
      if (!invoice || (invoice.network ?? 'testnet') !== this.#scope.network || invoice.genesisCommitment !== this.#scope.genesisCommitment ||
          !isPaymentRequestId(requestId)) throw new GottyPaymentOutputError(hash, 'unavailable');
      const transaction = invoiceTransaction(copyPublicPayment(invoice.transaction, this.#scope.network), connection.address, this.#scope.network);
      check();
      const output = await whileActive(signal, () => readOutput(requestId, hash, transaction, signal));
      check();
      if (!output || output.txId !== hash) throw new GottyPaymentOutputError(hash, 'unavailable');
      const payment = transaction.payload;
      const { deserializePaymentOutput } = await whileActive(signal, () => import('./output.ts'));
      const note = await deserializePaymentOutput(output, { payer: accountIdHex(connection.address, this.#scope.network),
        recipient: accountIdHex(payment.recipientAddress, this.#scope.network), faucet: accountIdHex(payment.faucetId, this.#scope.network), amount: BigInt(payment.amount) }, signal, check);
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
    notify(() => { this.emit('error', error); });
    return error;
  }
}
