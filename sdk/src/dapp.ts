export type { NetworkScope } from './miden/deployment.ts';
export { accountIdHex as toMidenAccountId, toTestnetAccountId } from './dapp/account-id.ts';
export { isPaymentRequestId } from './dapp/protocol.ts';
export { connectPaymentHost, waitForPaymentStatus, PaymentHostError, type FungibleAssetHostConnection, type PaymentHostConnection, type ConnectedPaymentHost, type SwapPaymentHostConnection,
  type PublicPaymentOutputHostConnection, type PublicPaymentOutput, type PrivateClaimHostConnection, type PrivatePaymentHostConnection, type PrivateSendHostConnection, type PrivatePaymentDeliveryStatus,
  type PersistPrivatePayment, type PaymentRequestStatus, type PaymentErrorCode } from './dapp/client.ts';
export { attachPaymentFrame, type PaymentFrameOptions, type FungibleAssetsFrameOptions } from './dapp/host.ts';
export type { FungibleAssetsPermission, RequestedAssetDisclosure } from './dapp/assets.ts';
export type {
  PaymentApproval, RequestedPayment, SwapFillApproval, RequestedSwapDisclosure, PrivateSwapFillPermission,
  PrivateClaimApproval, RequestedClaimDisclosure, PrivateClaimPermission,
} from './dapp/permissions.ts';
export { createPaymentJournal, type PaymentDecision, type PaymentJournal, type PaymentRequestKey, type SavedPayment } from './dapp/journal.ts';
export { createPrivatePaymentOutbox, type PrivatePaymentOutbox, type SavedPrivatePayment } from './dapp/outbox.ts';
export type { PrivateSendApproval, PrivateSendPermission, RequestedPrivateDelivery, RequestedSendDisclosure } from './dapp/delivery.ts';
