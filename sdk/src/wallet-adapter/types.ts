import type { MidenNetworkName, NetworkScope } from '../miden/deployment.ts';
import type { MidenSendTransaction, MidenTransaction, TransactionType } from '@miden-sdk/miden-wallet-adapter-base';
import type {
  ConnectedPaymentHost, FungibleAssetHostConnection, PrivateClaimHostConnection, PrivateSendHostConnection,
  PublicPaymentOutputHostConnection,
} from '../dapp/client.ts';

export type SendPayload<V extends 'public' | 'private'> = Readonly<MidenSendTransaction & { noteType: V; recallBlocks?: undefined }>;
export type SendTransaction<V extends 'public' | 'private'> = {
  readonly type: TransactionType.Send;
  readonly payload: SendPayload<V>;
};
export type GottyPaymentTransaction = SendTransaction<'public'>;
export type GottyPrivatePaymentTransaction = SendTransaction<'private'>;
export type GottyPaymentInvoice = (NetworkScope | { readonly network?: undefined; readonly genesisCommitment?: never }) & Readonly<{ requestId: string; transaction: MidenTransaction }>;
export type FindInvoice = (txHash: string, payer: string, signal: AbortSignal, scope: NetworkScope) =>
  GottyPaymentInvoice | undefined | Promise<GottyPaymentInvoice | undefined>;
/** The app's payout locator. Account and faucet IDs use canonical hex and the amount is in base units. */
export type GottyPrivateClaim = Readonly<{ accountId: string; noteId: string; faucetId: string; amount: number }>;
export type ReserveClaim = (claim: GottyPrivateClaim, signal: AbortSignal, scope: NetworkScope) => string | Promise<string>;
export type ReservePrivatePayment = (transaction: GottyPrivatePaymentTransaction, signal: AbortSignal, scope: NetworkScope) => string | Promise<string>;
export type AdapterConnection = ConnectedPaymentHost & Partial<Pick<PublicPaymentOutputHostConnection, 'getPublicPaymentOutput'>> &
  Partial<Pick<PrivateClaimHostConnection, 'requestPrivateClaim'>> &
  Partial<Pick<PrivateSendHostConnection, 'requestPrivatePayment' | 'receivePrivatePayment'>> &
  Partial<Pick<FungibleAssetHostConnection, 'requestAssets'>>;
export type GottyWalletAdapterOptions = {
  hostOrigin: string;
  /** A new network requires a new adapter, connection and grant. Defaults to Testnet. */
  network?: MidenNetworkName;
  /** Persist or recover this invoice's ID before returning it. Distinct purchases can have identical terms. */
  getRequestId(transaction: GottyPaymentTransaction, signal: AbortSignal, scope: NetworkScope): string | Promise<string>;
  /** Offer waitForTransaction for this merchant's public invoices, including after reload. */
  publicPaymentOutput?: { findInvoice: FindInvoice };
  /** Offer requestConsume for a private P2ID payout supplied by the app. Persist its own request ID before returning. */
  privateP2idClaim?: { getRequestId: ReserveClaim };
  /** Fund a private P2ID for this merchant's pinned recipient. Reserve a separate ID for each purchase. */
  privateP2idSend?: { recipientId: string; getRequestId: ReservePrivatePayment };
  /** Offer a fresh, host-approved read of all fungible vault balances when the dapp requests Assets. */
  fungibleAssets?: boolean;
};
/** Select just the official requestAssets method, without enabling payment or invoice methods. */
export type GottyAssetAdapterOptions = {
  hostOrigin: string;
  /** A new network requires a new adapter, connection and grant. Defaults to Testnet. */
  network?: MidenNetworkName;
  fungibleAssets: true;
  getRequestId?: never;
  publicPaymentOutput?: never;
  privateP2idClaim?: never;
  privateP2idSend?: never;
};
export type AdapterOptions = GottyWalletAdapterOptions | GottyAssetAdapterOptions;
export type PaymentMethod<Options, Method> = Options extends GottyAssetAdapterOptions ? undefined : Method;
export type ReadAssets = FungibleAssetHostConnection['requestAssets'];
