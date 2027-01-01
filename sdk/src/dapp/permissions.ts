import type { NetworkScope } from '../miden/deployment.ts';
import type {
  MidenSession, PrivateClaimDisclosure, PrivateClaimReview, ProvingMode, Review, SwapFillDisclosure, SwapFillReview,
} from '../index.ts';
import type { PrivateSendPermission, PrivateSendReview } from './delivery.ts';
import type { PaymentJournal } from './journal.ts';

export type CheckoutSession<Mode extends ProvingMode = 'remote'> = Pick<MidenSession<Mode>, 'address' | 'id' | 'network' | 'genesisCommitment' | 'tokenId' | 'signal' | 'prepareSend' | 'cancelReview' | 'authorize' | 'getOperationStatus'>
  & Partial<Pick<MidenSession<Mode>, 'proving' | 'resumeSignedApproval' | 'prepareSwapFill' | 'preparePrivateClaim' | 'getPrivateSendReceipt' | 'getPublicPaymentOutput'>>;
type PublicReview = Extract<Review, { kind: 'send'; visibility: 'public' }>;
export type CheckoutReview = PublicReview | SwapFillReview | PrivateClaimReview | PrivateSendReview;
export type Approval<R extends CheckoutReview> = NetworkScope & Readonly<{ origin: string; requestId: string; review: R }>;
export type Confirm<T> = (request: T, signal: AbortSignal) => boolean | Promise<boolean>;
export type PaymentApproval = Approval<PublicReview>;
export type RequestedPayment = NetworkScope & Readonly<{ origin: string; requestId: string; sender: string; recipient: string; faucetId: string; amount: bigint }>;
export type SwapFillApproval = Approval<SwapFillReview>;
export type RequestedSwapDisclosure<Mode extends ProvingMode = 'remote'> = NetworkScope & Readonly<{ origin: string; requestId: string; disclosure: SwapFillDisclosure<Mode> }>;
export type PrivateSwapFillPermission<Mode extends ProvingMode = 'remote'> = {
  confirmDisclosure: Confirm<RequestedSwapDisclosure<Mode>>;
  confirmSwapFill: Confirm<SwapFillApproval>;
  confirmApprovalRetry?: Confirm<SwapFillApproval>;
};
export type PrivateClaimApproval = Approval<PrivateClaimReview>;
export type RequestedClaimDisclosure<Mode extends ProvingMode = 'remote'> = NetworkScope & Readonly<{ origin: string; requestId: string; disclosure: PrivateClaimDisclosure<Mode> }>;
export type PrivateClaimPermission<Mode extends ProvingMode = 'remote'> = {
  confirmDisclosure: Confirm<RequestedClaimDisclosure<Mode>>;
  confirmClaim: Confirm<PrivateClaimApproval>;
  confirmApprovalRetry?: Confirm<PrivateClaimApproval>;
};
export type CheckoutOptions<Mode extends ProvingMode = 'remote'> = {
  /** Local to the wallet host. Never forwarded to the merchant. */
  onPreparationError?: (error: unknown) => void;
  session: CheckoutSession<Mode>;
  journal: PaymentJournal;
  reviewRequest: Confirm<RequestedPayment>;
  confirmPayment: Confirm<PaymentApproval>;
  /** Ask the host user whether to reconcile an approval already signed in this session. */
  confirmApprovalRetry?: Confirm<PaymentApproval>;
  /** Allow this frame to read the verified public output of its own saved checkout payments. */
  publicPaymentOutput?: boolean;
  privateSwapFill?: PrivateSwapFillPermission<Mode>;
  privateP2idClaim?: PrivateClaimPermission<Mode>;
  privateP2idSend?: PrivateSendPermission<Mode>;
};
