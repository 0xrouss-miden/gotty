import { TransactionRequest, type MidenClient, type RpcClient } from '@miden-sdk/miden-sdk';
import { GuardianHttpError, type GuardianHttpClient } from '@openzeppelin/guardian-client';
import type { Multisig, Proposal } from '@openzeppelin/miden-multisig-client';
import { WalletPreparationError } from '../../evm/prompt.ts';
import { whileActive } from '../../lifetime.ts';
import type { createAccountAuthority } from '../guardian/authority.ts';
import { guardGuardianDispatch, guardGuardianExecution } from '../guardian/client-compat.ts';
import {
  AccountConflictError, ApprovalPublicationError, PilotError, PrivateClaimUnavailableError, RecallUnavailableError,
  ReviewCanceledError, ReviewExpiredError, ReviewPreflightError, SpendingSignatureRejectedError, WalletRequestError,
} from '../errors.ts';
import { approvalReadError, isFreshProposal, publishApproval, readMakerApproval, type ReviewedProposal } from './local.ts';
import { notify } from '../../notifications.ts';
import { rpcTip } from '../operation-recovery/chain.ts';
import { checkClaimUnspent } from '../notes/private.ts';
import { busyReview, matchesIntent, type Intent } from './selection.ts';
import type { Progress } from '../account/types.ts';
import type { PrivateNoteFile } from '../notes/types.ts';
import type { OperationHandle, OperationUpdate } from '../operation-recovery/types.ts';
import type { RecallReview, Review } from '../payments/types.ts';
import type { SwapFillReview, SwapOfferReview } from '../swaps/types.ts';
import { copyOfferFiles } from '../swaps/files.ts';
import type { TransactionLifecycle } from '../transactions/lifecycle.ts';

type Prepared = {
  draft: ReviewedProposal;
  review: Pick<Review | RecallReview | SwapFillReview | SwapOfferReview, 'kind' | 'id' | 'operation' | 'expiresAt'>;
  intent: Intent;
  file?: PrivateNoteFile;
};

type PendingReview = Prepared & {
  verifyCheckpoint?: OperationUpdate;
  signerRequested?: boolean;
  lifetime: AbortController;
  signal: AbortSignal;
};

// A custom signer can repeat the check after signing. The draft alone
// cannot tell us whether the current wallet request has already started.
function unsignedProposalId(current: PendingReview) {
  if (!current.signerRequested && isFreshProposal(current.draft)) return current.review.id;
}

export type ReviewPolicy = 'exclusive' | 'replace-unsigned' | 'reopen-send';

type ApprovalServices = {
  verifyNetwork: (signal: AbortSignal) => Promise<string>;
  notes: MidenClient['notes'];
  account: Multisig;
  authority: ReturnType<typeof createAccountAuthority>;
  guardian: GuardianHttpClient;
  rpc: RpcClient;
  exclusive: (action: () => Promise<void>) => Promise<void>;
  transactions: Pick<TransactionLifecycle, 'saveOperation' | 'prepareProver' | 'execute'>;
  sync: (signal: AbortSignal) => Promise<{ pending: boolean; nonce: number; localCommitment?: string; syncHeight: number }>;
  check: (signal?: AbortSignal) => void;
};

/** One review owns its consent, saved files and any signature awaiting publication.
 * The transaction takes over only after the reviewed proposal is approved.
 */
export class ReviewApproval {
  readonly #io: ApprovalServices;
  #current?: PendingReview;

  constructor(services: ApprovalServices) {
    this.#io = services;
  }

  get signed(): boolean { return !!this.#current?.draft.signed; }

  get retained() {
    const current = this.#current;
    return current?.draft.publicationUnknown ? { id: current.review.id, intent: current.intent } : undefined;
  }

  assertCanPrepare(policy: ReviewPolicy): void {
    const current = this.#current;
    if (!current) return;
    if (current.signal.aborted && !current.draft.signed) return this.cancel(current.review.id);
    if (current.draft.publicationUnknown) {
      // Only a native send can reopen the exact approval already published to Guardian.
      if (policy === 'reopen-send' && current.intent.kind === 'send' && current.intent.reclaimAtBlock === undefined) return;
      throw busyReview(true);
    }
    if (policy === 'exclusive' || current.draft.signed || current.intent.kind === 'private-send' ||
        current.review.kind === 'recall' || (current.intent.kind === 'send' && current.intent.reclaimAtBlock !== undefined)) {
      throw busyReview(false);
    }
  }

  stage(prepared: Prepared, caller?: AbortSignal): void {
    const retained = this.#current;
    if (retained?.draft.publicationUnknown) {
      const { proposal, published } = prepared.draft;
      const signerId = this.#io.authority.signer.commitment.toLowerCase();
      const signature = retained.draft.signed?.signatures.find(entry => entry.signerId.toLowerCase() === signerId)?.signature;
      if (!published || prepared.review.id !== retained.review.id || !signature ||
          !proposal.signatures.some(entry => entry.signerId.toLowerCase() === signerId &&
            entry.signature.signature.toLowerCase() === signature.signature.toLowerCase())) throw busyReview(true);
    }
    const lifetime = new AbortController();
    this.#current = { ...prepared, lifetime, signal: caller ? AbortSignal.any([caller, lifetime.signal]) : lifetime.signal };
  }

  cancel(reviewId: string): void {
    const current = this.#current;
    if (!current || current.review.id !== reviewId) return;
    const unsigned = unsignedProposalId(current);
    this.close(unsigned ? new ReviewCanceledError(unsigned) : undefined);
  }

  close(reason?: ReviewCanceledError): void {
    const current = this.#current;
    this.#current = undefined;
    current?.lifetime.abort(reason);
  }

  async requireUnexecutedCreation(operation: OperationHandle, signal: AbortSignal) {
    this.#io.check(signal);
    const delta = await this.#io.guardian.getDelta(this.#io.account.accountId, operation.nonce).catch(error => {
      if (error instanceof GuardianHttpError && error.code === 'delta_not_found') return undefined;
      throw error;
    });
    this.#io.check(signal);
    if (delta) throw new PilotError('Guardian has already recorded a delta at this nonce. Check the original operation.');
  }

  // Capture this review before the account observer queues the work. A user
  // can cancel it while a previous account read is still draining.
  async authorize(reviewId: string, operation: AbortSignal, progress: Progress, verifyCheckpoint?: OperationUpdate) {
    const current = this.#current;
    try {
      await this.#io.exclusive(async () => {
        if (!current || current.review.id !== reviewId) throw new PilotError('Review the transaction again.');
        current.signal.throwIfAborted();
        current.verifyCheckpoint ??= verifyCheckpoint;
        return this.#completeApproval(current, operation, progress, false);
      });
    } catch (error) {
      // Session teardown can release the caller before a wallet check drains.
      // The captured review still knows whether its signer was ever called.
      const { signal } = this.#io.authority;
      if (signal.aborted && error === signal.reason && current && current.review.id === reviewId) {
        const unsigned = unsignedProposalId(current);
        if (unsigned) throw new ReviewCanceledError(unsigned);
      }
      throw error;
    }
  }

  async resume(reviewId: string, operation: AbortSignal, progress: Progress, verifyCheckpoint?: OperationUpdate): Promise<void> {
    const current = this.#current;
    const signed = current?.draft.signed;
    if (!current || current.review.id !== reviewId || current.draft.publicationUnknown !== true || signed?.id !== reviewId ||
        signed.txSummary !== current.draft.proposal.txSummary ||
        !signed.signatures.some(entry => entry.signerId.toLowerCase() === this.#io.authority.signer.commitment.toLowerCase())) {
      throw new PilotError('No retained signed approval is available for this review. Check its status.');
    }
    current.verifyCheckpoint ??= verifyCheckpoint;
    return this.#completeApproval(current, operation, progress, true);
  }

  async #saveReview(current: PendingReview, signal: AbortSignal): Promise<void> {
    const { review, intent } = current;
    const check = () => this.#io.check(signal);
    if (intent.kind === 'swap-offer' && !intent.restored) {
      await whileActive(signal, () => intent.saveOfferFiles(copyOfferFiles(intent.files), signal));
      check();
    }
    if (intent.kind === 'private-send' && !intent.restored) {
      await whileActive(signal, () => intent.saveNoteFile?.(signal));
      check();
    }
    if (intent.kind === 'send' && intent.visibility === 'private' && intent.saveNoteFile) {
      if (!current.file) throw new PilotError('The verified private note file is unavailable.');
      const { saveNoteFile } = intent, file = { ...current.file, bytes: current.file.bytes.slice() };
      await whileActive(signal, () => saveNoteFile(file, signal));
      check();
    }
    await this.#io.transactions.saveOperation(review.operation, signal);
    check();
  }

  #preflight(current: PendingReview, signal: AbortSignal, resuming: boolean) {
    const { draft, review, intent, verifyCheckpoint } = current;
    const { proposal } = draft;
    const check = () => this.#io.check(signal);
    const readFailed = (error: unknown): never => { check(); throw approvalReadError(draft, error); };
    const serviceFailed = (active: AbortSignal) => (error: unknown): never => {
      this.#io.check(active);
      throw approvalReadError(draft, error, unsignedProposalId(current));
    };
    const suppliedClaim = intent.kind === 'claim' ? intent.authenticated : undefined;
    const isRecall = review.kind === 'recall';
    const verifyInput = suppliedClaim && ((active: AbortSignal) => checkClaimUnspent(this.#io.rpc, suppliedClaim, active).catch(error => {
      this.#io.check(active);
      if (isRecall && error instanceof PrivateClaimUnavailableError && error.reason === 'consumed') {
        throw new RecallUnavailableError(suppliedClaim.noteId, { reason: 'spent' });
      }
      throw approvalReadError(draft, error, unsignedProposalId(current), 'nullifier');
    }));
    const reclaim = intent.kind === 'send' ? intent.reclaimAtBlock : undefined;
    const requireReviewWindow = (height: number, funding: boolean) => {
      const pastRecovery = funding && reclaim !== undefined && height >= reclaim;
      if (!pastRecovery && (review.expiresAt === undefined || height < review.expiresAt)) return;
      if (this.#current === current) this.#current = undefined;
      throw new ReviewExpiredError(pastRecovery ? 'recovery_block_reached' : 'review_expired', unsignedProposalId(current));
    };
    const hasHeightLimit = review.expiresAt !== undefined || reclaim !== undefined;
    type Check = 'prompt' | 'approval' | 'execution';
    const checkWindow = async (active: AbortSignal, kind: Check) => {
      const tip = await rpcTip(this.#io.rpc).catch(error => {
        this.#io.check(active);
        const unsigned = kind === 'prompt' && unsignedProposalId(current);
        if (unsigned) throw new ReviewPreflightError('review_height_unavailable', unsigned, error);
        throw approvalReadError(draft, error);
      });
      this.#io.check(active);
      requireReviewWindow(tip, kind !== 'execution');
    };
    const checkConditions = async (active: AbortSignal, kind?: Check) => {
      this.#io.check(active);
      if (kind) {
        await this.#io.verifyNetwork(active).catch(serviceFailed(active));
        if (hasHeightLimit) await checkWindow(active, kind);
      }
      if (verifyInput) {
        // Avoid disclosing a nullifier for an expired review. An unspent response can itself arrive too late.
        await verifyInput(active);
        if (kind && hasHeightLimit) await checkWindow(active, kind);
      }
      this.#io.check(active);
    };
    const verifyReservation = verifyCheckpoint && ((active: AbortSignal) =>
      whileActive(active, () => verifyCheckpoint(review.operation, active)).catch(readFailed));
    const verify = async (kind?: Check, active = signal) => {
      this.#io.check(active);
      if (verifyReservation) await verifyReservation(active);
      await checkConditions(active, kind);
      // A chain read can outlast the reservation. Its final read can also outlast the deployment or approval.
      if (verifyReservation && (kind || verifyInput)) {
        await verifyReservation(active);
        if (kind) await checkConditions(active, kind);
      }
    };
    // Verify only public status and key here. A delegated read would supersede the signed request timestamp.
    const beforeDispatch = verify;
    const validateState = async (beforeWrite = false) => {
      // Account sync discloses identifiers. Verify the deployment first, independently of any funding deadline.
      await this.#io.verifyNetwork(signal).catch(serviceFailed(signal));
      const { pending, nonce, localCommitment, syncHeight } = await this.#io.sync(signal).catch(serviceFailed(signal));
      if (nonce + 1 !== proposal.nonce || localCommitment !== draft.baseCommitment) {
        throw new AccountConflictError('account_state_changed');
      }
      if (pending) throw new AccountConflictError('account_busy');
      if (intent.kind === 'claim' || intent.kind === 'swap-fill') {
        const inputId = intent.kind === 'swap-fill' ? intent.offer.noteId : intent.note.id;
        const record = await this.#io.notes.get(inputId).catch(readFailed);
        try {
          check();
          if (suppliedClaim && record?.isConsumed()) {
            if ('recall' in intent) throw new RecallUnavailableError(inputId, { reason: 'spent' });
            throw new PrivateClaimUnavailableError('consumed', inputId);
          }
          if (!record?.isAuthenticated() || record.isConsumed()) throw new PilotError('The reviewed input note is no longer available.');
        } finally { record?.free?.(); }
      }
      // The Guardian queue and note reads can outlast the height captured at the start of sync.
      const enforceFundingWindow = reclaim !== undefined && (!resuming || beforeWrite);
      const limit = enforceFundingWindow ? Math.min(reclaim, review.expiresAt ?? reclaim) : review.expiresAt;
      const tip = beforeWrite && limit !== undefined && syncHeight < limit
        ? await rpcTip(this.#io.rpc).catch(readFailed) : syncHeight;
      check();
      requireReviewWindow(Math.max(syncHeight, tip), enforceFundingWindow);
    };
    const beforePrompt = (active: AbortSignal) => verify('prompt', active);
    const beforePublish = async () => {
      if (verifyReservation) await verifyReservation(signal);
      await validateState(true);
      await verify('approval');
    };
    return { validateState, verifyInput, verify, beforePrompt, beforePublish, beforeDispatch };
  }

  async #completeApproval(current: PendingReview, operation: AbortSignal, progress: Progress, resuming: boolean): Promise<void> {
    const signal = AbortSignal.any([this.#io.authority.signal, operation, current.signal]);
    this.#io.check(signal);
    // Startup never contacts Guardian. A failure or cancellation here leaves recovery possible.
    const startup = this.#io.transactions.prepareProver(signal);
    const worker = startup && await startup;
    const execute = () => this.#authorizeAndExecute(current, signal, progress, resuming, worker);
    try {
      if (!resuming) return await execute();
      // Guardian can fall back to wallet HTTP authentication after recording the spend approval.
      const check = () => this.#io.check(signal);
      await this.#io.authority.readOnly(() => guardGuardianExecution(this.#io.guardian, check, execute));
    } catch (error) {
      const id = current.review.id;
      // Only a definite refusal resolves a wallet request once it starts.
      // An earlier lost reply stays unresolved across authorization attempts.
      if (current.signerRequested && isFreshProposal(current.draft)) {
        if (error instanceof SpendingSignatureRejectedError && error.proposalId === id) current.signerRequested = false;
        else current.draft.signatureUnknown = true;
      }
      if (resuming && !(error instanceof ApprovalPublicationError && error.proposalId === id)) this.cancel(id);
      if (error instanceof WalletPreparationError) {
        // A fallback connector's verification can be canceled after an
        // earlier signer lost its reply. Only a fresh review can be released.
        const unsigned = unsignedProposalId(current);
        const { cause } = error;
        if (!unsigned) throw cause;
        if (cause instanceof WalletRequestError && cause.code === 'wallet_request_rejected') {
          throw new SpendingSignatureRejectedError(unsigned, cause);
        }
        throw new ReviewPreflightError('review_wallet_unavailable', unsigned, cause);
      }
      throw error;
    } finally { worker?.terminate(); }
  }

  async #authorizeAndExecute(current: PendingReview, signal: AbortSignal, progress: Progress, resuming: boolean, worker?: Worker) {
    const { draft, review, intent, verifyCheckpoint } = current;
    const { proposal } = draft;
    const check = () => this.#io.check(signal);
    check();
    if (!resuming) await this.#saveReview(current, signal);
    check();
    const guardian = this.#io.guardian;
    const isRecall = review.kind === 'recall';
    const { validateState, verifyInput, verify, beforePrompt, beforePublish, beforeDispatch } = this.#preflight(current, signal, resuming);
    await validateState();
    let approved: Proposal;
    if ('requestBytes' in intent && intent.restored) {
      // A restored approval is read again. It must never fall back to collecting a fresh signature.
      approved = await this.#io.authority.readOnly(async () => {
        await this.requireUnexecutedCreation(review.operation, signal);
        const held = await guardian.getDeltaProposal(review.operation.accountId, proposal.id);
        const approval = await readMakerApproval(draft, held, this.#io.authority.signer);
        await validateState(true);
        return approval;
      });
    } else {
      const publish = () => guardGuardianDispatch(guardian, check, beforeDispatch, () =>
        publishApproval(draft, this.#io.account, guardian, this.#io.authority.signer.commitment, check, beforePublish));
      if (resuming) {
        approved = await publish();
      } else {
        notify(() => progress('signing'));
        const onPrompt = () => {
          // A refusal only describes the latest request. A custom signer
          // may already have signed before delegating to another connector.
          if (current.signerRequested) draft.signatureUnknown = true;
          current.signerRequested = true;
        };
        approved = await this.#io.authority.approve({
          commitment: review.id, accountId: review.operation.accountId,
          txSummary: proposal.txSummary, guardianEndpoint: guardian.endpoint,
        }, signal, publish, beforePrompt, onPrompt);
      }
    }
    if (approved.id !== review.id || approved.txSummary !== proposal.txSummary || !matchesIntent(approved.metadata, intent)) {
      throw new PilotError('The signed transaction differs from the one you reviewed.');
    }
    // A previously delivered approval can be reconciled without signing or publishing it again.
    if (verifyCheckpoint || verifyInput) await verify();
    check();
    notify(() => progress('proving'));
    check();
    this.#current = undefined;
    const request = () => guardGuardianDispatch(guardian, check, beforeDispatch, () => 'requestBytes' in intent
      ? this.#signedCreationRequest(proposal.id, intent.requestBytes, check)
      : this.#io.authority.withExecutionSignal(signal, () => guardGuardianExecution(guardian, check,
        () => this.#io.account.createTransactionProposalRequest(proposal.id), isRecall ? verify : undefined)));
    await this.#io.transactions.execute({
      operation: review.operation, verifyCheckpoint, verifyRecallInput: isRecall ? verifyInput : undefined,
      initialCommitment: draft.baseCommitment,
      inputNoteId: intent.kind === 'swap-fill' ? intent.offer.noteId : intent.kind === 'claim' ? intent.note.id : undefined,
    }, request, signal, progress, worker);
  }

  async #signedCreationRequest(id: string, bytes: Uint8Array, check: () => void) {
    // The multisig client re-executes this recipe and verifies the approvals before requesting Guardian's acknowledgement.
    const advice = await this.#io.authority.readOnly(() => guardGuardianExecution(this.#io.guardian, check,
      () => this.#io.account.prepareCustomExecution(id, bytes)));
    try {
      check();
      const request = TransactionRequest.deserialize(bytes);
      try { return request.extendAdviceMap(advice); } finally { request.free?.(); }
    } finally { advice.free?.(); }
  }
}
