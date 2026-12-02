import type { MidenSendTransaction, MidenTransaction, TransactionType, WalletName } from '@miden-sdk/miden-wallet-adapter-base';
// Version 0.17.8 publishes a bundler entry but no Node entry. These modules also work during SSR.
import { BaseWalletAdapter, WalletReadyState } from '@miden-sdk/miden-wallet-adapter-base/dist/adapter.js';
import { WalletConnectionError, WalletError, WalletNotConnectedError, WalletNotReadyError, WalletPrivateDataPermissionError, WalletTransactionError } from '@miden-sdk/miden-wallet-adapter-base/dist/errors.js';
import { AllowedPrivateData, PrivateDataPermission, WalletAdapterNetwork } from '@miden-sdk/miden-wallet-adapter-base/dist/types.js';
import { bech32m, hex } from '@scure/base';
import { connectPaymentHost, type ConnectedPaymentHost } from './dapp/client.ts';
import { copyPublicPayment } from './dapp/payment.ts';
import { isPaymentRequestId, paymentOrigin, PaymentHostError, type PaymentRequestStatus } from './dapp/protocol.ts';
import { whileActive } from './lifetime.ts';

export type { PaymentRequestStatus } from './dapp/protocol.ts';
export type GottyPaymentTransaction = {
  readonly type: TransactionType.Send;
  readonly payload: Readonly<MidenSendTransaction & { noteType: 'public'; recallBlocks?: undefined }>;
};
export type GottyWalletAdapterOptions = {
  hostOrigin: string;
  /** Persist or recover this invoice's ID before returning it. Distinct purchases can have identical terms. */
  getRequestId(transaction: GottyPaymentTransaction, signal: AbortSignal): string | Promise<string>;
};

type PaymentStatus = Exclude<PaymentRequestStatus['status'], 'included'>;
const statusMessage: Record<PaymentStatus, string> = {
  pending: 'Payment is pending. Check this request for its transaction ID.',
  confirmed: 'The proposal was confirmed. Check this request for its transaction ID.',
  unknown: 'The payment outcome is unknown. Check this request before paying again.',
  denied: 'The payment was declined.',
  expired: 'The payment approval expired.',
  replaced: 'The payment proposal was replaced.',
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

// A v0.17 testnet AccountId address is a Bech32m type byte followed by the 15-byte account ID.
function accountIdHex(address: string): string {
  if (/^0x[0-9a-f]{30}$/i.test(address)) return address.toLowerCase();
  const { prefix, bytes } = bech32m.decodeToBytes(address);
  if (prefix !== 'mtst' || bytes.length !== 16 || bytes[0] !== 0xe8) throw new PaymentHostError('invalid_request');
  return '0x' + hex.encode(bytes.subarray(1));
}

function asWalletError(error: unknown, Type: typeof WalletError) {
  return error instanceof WalletError ? error : new Type(error instanceof Error ? error.message : 'The wallet request failed.', error);
}

/** A public P2ID payment adapter for a dApp embedded in its configured EVM wallet host. */
export class GottyWalletAdapter extends BaseWalletAdapter<'Gotty'> {
  readonly name = 'Gotty' as WalletName<'Gotty'>;
  readonly icon: string = 'data:image/svg+xml,%3Csvg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"%3E%3Crect width="32" height="32" rx="6" fill="%23171919"/%3E%3Cpath d="M22 10a9 9 0 1 0 1 11v-6h-8v4h4v1a5 5 0 1 1 0-7z" fill="white"/%3E%3C/svg%3E';
  readonly publicKey = null;
  readonly supportedTransactionVersions = null;
  readonly #hostOrigin: string;
  #getRequestId: GottyWalletAdapterOptions['getRequestId'];
  #opening?: { controller: AbortController; result: Promise<void> };
  #connection?: ConnectedPaymentHost;
  #restore?: AbortController;

  constructor({ hostOrigin, getRequestId }: GottyWalletAdapterOptions) {
    super();
    this.#hostOrigin = paymentOrigin(hostOrigin);
    if (typeof getRequestId !== 'function') throw new TypeError('Provide a durable invoice request ID callback.');
    this.#getRequestId = getRequestId;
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
      throw this.#report(new WalletPrivateDataPermissionError('This adapter shares the selected address for public payments.'));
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
      const connection = await connectPaymentHost({ hostOrigin: this.#hostOrigin, signal: controller.signal });
      opened = connection;
      controller.signal.throwIfAborted();
      connection.signal.throwIfAborted();
      accountIdHex(connection.address);
      this.#connection = connection;
      connection.signal.addEventListener('abort', () => {
        window.removeEventListener('pagehide', hide);
        if (this.#connection === connection) {
          this.#connection = undefined;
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
    return this.#pay({ type: 'send', payload: transaction });
  }
  requestTransaction(transaction: MidenTransaction): Promise<string> {
    return this.#pay(transaction);
  }

  async #pay(transaction: unknown): Promise<string> {
    const connection = this.#requireConnection();
    try {
      const payment = copyPublicPayment(transaction);
      if (!payment || accountIdHex(payment.payload.senderAddress) !== accountIdHex(connection.address)) {
        throw new PaymentHostError('invalid_request');
      }
      accountIdHex(payment.payload.recipientAddress);
      accountIdHex(payment.payload.faucetId);
      const invoice: GottyPaymentTransaction = Object.freeze({
        type: payment.type as TransactionType.Send,
        payload: Object.freeze({ ...payment.payload, senderAddress: connection.address }),
      });
      const id = await whileActive(connection.signal, () => this.#getRequestId(invoice, connection.signal));
      connection.signal.throwIfAborted();
      if (!isPaymentRequestId(id)) throw new PaymentHostError('invalid_request');
      let result: PaymentRequestStatus;
      try {
        result = await connection.requestPayment(id, invoice);
        connection.signal.throwIfAborted();
      } catch (error) {
        if (connection.signal.aborted || (error instanceof PaymentHostError && error.code === 'unavailable')) {
          throw new GottyPaymentStatusError(id, 'unknown', error);
        }
        if (error instanceof PaymentHostError && error.code === 'denied') throw new GottyPaymentStatusError(id, 'denied', error);
        throw error;
      }
      if (result.status === 'included') return result.txId;
      throw new GottyPaymentStatusError(id, result.status);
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

  #requireConnection(): ConnectedPaymentHost {
    if (!this.#connection) throw this.#report(new WalletNotConnectedError('Connect to the payment host first.'));
    return this.#connection;
  }

  #report(error: WalletError) {
    this.emit('error', error);
    return error;
  }
}
