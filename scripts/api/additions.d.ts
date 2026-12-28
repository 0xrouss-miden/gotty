// Public names reviewed and added since dev.1. They merge into the reference modules,
// so verify.mjs fixes their shape too and still rejects every other new export.

declare module '@gotty/previous/operations' {
  import type { OperationHandle, Receipt } from "@gotty/previous/dist/miden/types";
  export function isIncludedReceipt(operation: OperationHandle, receipt: Receipt): receipt is Required<Receipt>;
}

declare module '@gotty/previous/dapp' {
  import type { PaymentRequestStatus } from "@gotty/previous/dist/dapp/client";
  export function isPaymentRequestId(value: unknown): value is string;
  export function waitForPaymentStatus(getStatus: (id: string) => Promise<PaymentRequestStatus>, requestId: string,
    { signal, intervalMs, timeoutMs }: { signal: AbortSignal; intervalMs?: number; timeoutMs?: number }): Promise<PaymentRequestStatus>;
}

declare module '@gotty/previous/dist/dapp/journal' {
  import type { OperationHandle } from "@gotty/previous/dist/miden/types";
  export interface PaymentJournal {
    denyUnsigned?(key: PaymentRequestKey, fingerprint: string, operation: OperationHandle, signal: AbortSignal): Promise<boolean>;
  }
}

declare module '@gotty/previous/miden/errors' {
  export class GuardianCompatibilityError extends PilotError {
      readonly code = "guardian_incompatible";
      readonly reason: 'environment' | 'version' | 'sessions';
      constructor(reason: GuardianCompatibilityError['reason'], message: string);
  }
  export class GuardianUnavailableError extends PilotError {
      readonly code = "guardian_unavailable";
      constructor(cause?: unknown);
  }
  export class ReviewCanceledError extends DOMException {
      readonly unsignedProposalId: string;
      constructor(unsignedProposalId: string);
  }
  export class ReviewExpiredError extends PilotError {
      readonly code: 'review_expired' | 'recovery_block_reached';
      readonly unsignedProposalId?: string;
      constructor(code: ReviewExpiredError['code'], unsignedProposalId?: string);
  }
  export class ReviewPreflightError extends PilotError {
      readonly code: 'review_height_unavailable' | 'review_wallet_unavailable';
      readonly unsignedProposalId: string;
      constructor(code: ReviewPreflightError['code'], unsignedProposalId: string, cause: unknown);
  }
  export class LocalProverUnavailableError extends PilotError {
      readonly code = "local_prover_unavailable";
      constructor();
  }
  export class SpendingSignatureRejectedError extends WalletRequestError {
      readonly proposalId: string;
      constructor(proposalId: string, cause: WalletRequestError);
  }
  export class InsufficientBalanceError extends PilotError {
      readonly code = "insufficient_balance";
      readonly reason: 'asset' | 'fee';
      constructor(reason: InsufficientBalanceError['reason'], message: string, cause?: unknown);
  }
}

declare module '@gotty/previous/miden' {
  export { GuardianCompatibilityError, GuardianUnavailableError } from "@gotty/previous/miden/errors";
  export { ReviewCanceledError, ReviewExpiredError, ReviewPreflightError } from "@gotty/previous/miden/errors";
  export { LocalProverUnavailableError, SpendingSignatureRejectedError } from "@gotty/previous/miden/errors";
  export { InsufficientBalanceError } from "@gotty/previous/miden/errors";
}

declare module '@gotty/previous' {
  import type { FungibleAmount, NonFungibleAsset } from "@gotty/previous/dist/miden/types";
  import type { ProvingMode } from "@gotty/previous/dist/miden/proving";
  export type PrivateInboxNote = Readonly<{
    noteId: string;
    senderId: string;
    recipientId: string;
    noteBytes: Uint8Array;
  }> & (
    | Readonly<{ kind: 'fungible'; assets: readonly FungibleAmount[] }>
    | Readonly<{ kind: 'nonFungible'; asset: NonFungibleAsset }>
  );
  export function getPrivateNoteInbox<Mode extends ProvingMode>(session: MidenSession<Mode>,
    { signal }?: { signal?: AbortSignal }): Promise<readonly PrivateInboxNote[]>;
  export { GuardianCompatibilityError, GuardianUnavailableError } from "@gotty/previous/miden/errors";
  export { ReviewCanceledError, ReviewExpiredError, ReviewPreflightError } from "@gotty/previous/miden/errors";
  export { LocalProverUnavailableError, SpendingSignatureRejectedError } from "@gotty/previous/miden/errors";
  export { InsufficientBalanceError } from "@gotty/previous/miden/errors";
}
