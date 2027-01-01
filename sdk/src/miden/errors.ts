import { PilotError, WalletRequestError } from './connection-errors.ts';

export { LocalProverUnavailableError, PilotError, WalletRequestError } from './connection-errors.ts';

/** Review cancellation or session teardown stopped a fresh proposal before the signer was called. */
export class ReviewCanceledError extends DOMException {
  readonly unsignedProposalId: string;

  constructor(unsignedProposalId: string) {
    super('Review canceled before signing.', 'AbortError');
    this.unsignedProposalId = unsignedProposalId;
  }
}

/** A required check stopped a fresh proposal before the spending prompt. */
export class ReviewPreflightError extends PilotError {
  readonly code: 'review_height_unavailable' | 'review_service_unavailable' | 'review_wallet_unavailable';
  readonly unsignedProposalId: string;

  constructor(code: ReviewPreflightError['code'], unsignedProposalId: string, cause: unknown) {
    const messages = {
      review_height_unavailable: 'Could not check the current Miden block before signing. Check your connection and review the transaction again.',
      review_service_unavailable: 'Could not reach the Miden RPC or Guardian before signing. Check the service and review the transaction again.',
      review_wallet_unavailable: 'Could not verify the wallet before signing. Check your wallet and review the transaction again.',
    };
    super(messages[code], { cause });
    this.name = 'ReviewPreflightError';
    this.code = code;
    this.unsignedProposalId = unsignedProposalId;
  }
}

export class ReviewExpiredError extends PilotError {
  readonly code: 'review_expired' | 'recovery_block_reached';
  /** Present only for a fresh proposal that expired before signing or publication. */
  declare readonly unsignedProposalId?: string;

  constructor(code: ReviewExpiredError['code'], unsignedProposalId?: string) {
    const recovery = code === 'recovery_block_reached';
    const reason = recovery ? 'The payment has reached its recovery block.' : 'The review expired.';
    const next = unsignedProposalId === undefined ? 'Check the original operation before preparing another transaction.'
      : recovery ? 'Choose a later block and review it again.' : 'Prepare the transaction again.';
    super(reason + ' ' + next);
    this.name = 'ReviewExpiredError';
    this.code = code;
    if (unsignedProposalId !== undefined) this.unsignedProposalId = unsignedProposalId;
  }
}

export class InsufficientBalanceError extends PilotError {
  readonly code = 'insufficient_balance';
  readonly reason: 'asset' | 'fee';

  constructor(reason: InsufficientBalanceError['reason'], message: string, cause?: unknown) {
    super(message, { cause });
    this.name = 'InsufficientBalanceError';
    this.reason = reason;
  }
}

export class RecallUnavailableError extends PilotError {
  readonly code = 'recall_unavailable';
  readonly reason: 'unverified' | 'too-early' | 'spent';
  readonly noteId: string;
  readonly reclaimAtBlock?: number;
  readonly observedTip?: number;

  constructor(noteId: string, state: { reason: 'unverified' | 'spent' } |
    { reason: 'too-early'; reclaimAtBlock: number; observedTip: number }) {
    super(state.reason === 'too-early' ? `This payment can be recovered from block ${state.reclaimAtBlock}. The observed block is ${state.observedTip}.`
      : state.reason === 'spent' ? 'This public note has already been consumed.' : 'The funding transaction and this recallable payment could not be verified.');
    this.name = 'RecallUnavailableError';
    this.reason = state.reason;
    this.noteId = noteId;
    if (state.reason === 'too-early') {
      this.reclaimAtBlock = state.reclaimAtBlock;
      this.observedTip = state.observedTip;
    }
  }
}

export class PrivateClaimUnavailableError extends PilotError {
  readonly code = 'private_claim_unavailable';
  readonly reason: 'awaiting-inclusion' | 'consumed';
  readonly noteId: string;

  constructor(reason: PrivateClaimUnavailableError['reason'], noteId: string) {
    super(reason === 'consumed' ? 'This private note has already been consumed.' : 'This private note is awaiting inclusion.');
    this.name = 'PrivateClaimUnavailableError';
    this.reason = reason;
    this.noteId = noteId;
  }
}

export class ApprovalPublicationError extends PilotError {
  readonly code = 'approval_publication_unknown';
  readonly proposalId: string;

  constructor(proposalId: string, cause: unknown) {
    super('Guardian could not confirm the wallet approval. Continue the same review in this session to reconcile it.', { cause });
    this.name = 'ApprovalPublicationError';
    this.proposalId = proposalId;
  }
}

/** The user refused a fresh, unpublished spend at the signing prompt or during Dynamic signing verification. */
export class SpendingSignatureRejectedError extends WalletRequestError {
  readonly proposalId: string;

  constructor(proposalId: string, cause: WalletRequestError) {
    super('wallet_request_rejected', cause.providerCode, cause);
    this.name = 'SpendingSignatureRejectedError';
    this.proposalId = proposalId;
  }
}

export class AccountConflictError extends PilotError {
  readonly code: 'account_busy' | 'account_state_changed';

  constructor(code: AccountConflictError['code'], cause?: unknown) {
    super(code === 'account_busy'
      ? 'Another account operation is in progress. Refresh its status before continuing.'
      : 'The account state changed. Refresh and review the transaction again.', { cause });
    this.name = 'AccountConflictError';
    this.code = code;
  }
}

export class GuardianCompatibilityError extends PilotError {
  readonly code = 'guardian_incompatible';
  readonly reason: 'environment' | 'version' | 'sessions';

  constructor(reason: GuardianCompatibilityError['reason'], message: string) {
    super(message);
    this.name = 'GuardianCompatibilityError';
    this.reason = reason;
  }
}

export class RpcUnavailableError extends PilotError {
  readonly code = 'rpc_unavailable';

  constructor(cause?: unknown) {
    super('The Miden RPC is unavailable.', { cause });
    this.name = 'RpcUnavailableError';
  }
}

export class GuardianUnavailableError extends PilotError {
  readonly code = 'guardian_unavailable';

  constructor(cause?: unknown) {
    super('Guardian is unavailable. Try again.', { cause });
    this.name = 'GuardianUnavailableError';
  }
}

export class GuardianSessionEndedError extends PilotError {
  readonly code = 'guardian_session_ended';
  readonly reason: 'expired' | 'revoked' | 'rejected';

  constructor(reason: GuardianSessionEndedError['reason']) {
    const messages = {
      expired: 'Your Miden session expired.',
      revoked: 'Guardian revoked this Miden session.',
      rejected: 'Guardian no longer accepts this Miden session.',
    };
    super(`${messages[reason]} Reconnect to Miden with your selected wallet.`);
    this.name = 'GuardianSessionEndedError';
    this.reason = reason;
  }
}

export class AccountSelectionRequiredError extends PilotError {
  readonly accountIds: readonly string[];

  constructor(accountIds: readonly string[]) {
    super('Choose which Miden account to recover.');
    this.name = 'AccountSelectionRequiredError';
    this.accountIds = Object.freeze([...accountIds]);
  }
}
