import {
  TransactionProver, Word, type MidenClient, type RpcClient, type TransactionExecution, type TransactionProof,
  type TransactionRequest,
} from '@miden-sdk/miden-sdk';
import type { GuardianHttpClient } from '@openzeppelin/guardian-client';
import { whileActive } from '../../lifetime.ts';
import { canonicalWord } from '../address.ts';
import { PilotError } from '../errors.ts';
import { withNativeHandles } from '../native-handles.ts';
import { proveLocally, startLocalProver } from '../proving/local-prover.ts';
import { hasSpend } from '../notes/spend.ts';
import { notify } from '../../notifications.ts';
import { sameReviewedOperation } from '../operation-recovery/handle.ts';
import { inspectOperation, rpcTip } from '../operation-recovery/chain.ts';
import { isSubmissionOutcomeUnknown } from './submission-error.ts';
import { privateSendReceipt, type readPrivateSendFile } from '../operation-recovery/private-receipt.ts';
import type { ProverDisclosure, ProvingMode } from '../proving/policy.ts';
import type { Progress, Snapshot } from '../account/types.ts';
import type { OperationHandle, OperationStatus, OperationUpdate, PrivateSendReceipt, Receipt } from '../operation-recovery/types.ts';

type TransactionServices = {
  client: Pick<MidenClient, 'transactions' | 'getSyncHeight' | 'notes'>;
  guardian: GuardianHttpClient;
  rpc: RpcClient;
  prover: ProverDisclosure<ProvingMode>;
  check: (signal?: AbortSignal) => void;
  onOperationUpdate?: OperationUpdate;
};

type ApprovedOperation = {
  operation: OperationHandle;
  initialCommitment: string;
  inputNoteId?: string;
  verifyCheckpoint?: OperationUpdate;
  verifyRecallInput?: (signal: AbortSignal) => Promise<void>;
};

// Only an execution can be proved again. Only an inconclusive submission can retain
// the exact proof, and neither capability can be restored from an operation handle.
type Phase =
  | { kind: 'preparing' }
  | { kind: 'executed'; execution: TransactionExecution; eligible: boolean; checkpoint?: OperationHandle }
  | { kind: 'tracking' }
  | { kind: 'uncertain'; proof: TransactionProof; txId: string; txExpiresAt: number; eligible: boolean };

type Attempt = ApprovedOperation & { scanFrom: number; phase: Phase };
type State =
  | { kind: 'idle' }
  | { kind: 'pending'; attempt: Attempt }
  | { kind: 'confirmed'; receipt: Receipt }
  | { kind: 'expired' };

/** Owns the attempt and its outcome. The session serializes all calls on its account observer. */
export class TransactionLifecycle {
  readonly #io: TransactionServices;
  #state: State = { kind: 'idle' };

  constructor(services: TransactionServices) {
    this.#io = services;
  }

  get #attempt(): Attempt | undefined {
    return this.#state.kind === 'pending' ? this.#state.attempt : undefined;
  }

  get pending(): boolean { return this.#state.kind === 'pending'; }

  close(): void { this.#state = { kind: 'idle' }; }

  snapshot(): Pick<Snapshot, 'receipt' | 'expired' | 'retryProof' | 'retrySubmission'> {
    const phase = this.#attempt?.phase;
    return {
      receipt: this.#state.kind === 'confirmed' ? { ...this.#state.receipt } : undefined,
      expired: this.#state.kind === 'expired',
      retryProof: phase?.kind === 'executed' && phase.eligible,
      ...(phase?.kind === 'uncertain' && phase.eligible && {
        retrySubmission: { txId: phase.txId, txExpiresAt: phase.txExpiresAt },
      }),
    };
  }

  async status(operation: OperationHandle): Promise<OperationStatus> {
    const attempt = this.#attempt;
    const { result } = await inspectOperation(operation, this.#io.guardian, this.#io.rpc, operation.scanFrom);
    this.#io.check();
    if (result.status === 'confirmed') this.#recordConfirmation(attempt, operation, result.receipt);
    return result;
  }

  async privateReceipt(operation: OperationHandle, file: ReturnType<typeof readPrivateSendFile>, tokenId: string,
    check: () => void): Promise<PrivateSendReceipt | null> {
    const attempt = this.#attempt;
    const receipt = await privateSendReceipt(this.#io.guardian, this.#io.rpc, operation, file, tokenId, check);
    check();
    if (receipt && attempt?.operation.txId === receipt.txId) {
      this.#recordConfirmation(attempt, { ...operation, txId: receipt.txId, txExpiresAt: operation.txExpiresAt ?? attempt.operation.txExpiresAt },
        { proposalId: operation.proposalId, txId: receipt.txId, block: receipt.block });
    }
    return receipt;
  }

  async saveOperation(operation: OperationHandle, signal: AbortSignal): Promise<void> {
    const save = this.#io.onOperationUpdate;
    if (save) await whileActive(signal, () => save(operation, signal));
  }

  prepareProver(signal: AbortSignal) {
    return this.#io.prover.mode === 'local' ? startLocalProver(signal) : undefined;
  }

  async execute(approved: ApprovedOperation, request: () => Promise<TransactionRequest>, signal: AbortSignal, progress: Progress, worker?: Worker): Promise<void> {
    const attempt: Attempt = { ...approved, scanFrom: approved.operation.scanFrom, phase: { kind: 'preparing' } };
    this.#state = { kind: 'pending', attempt };
    const signed = await request();
    if (attempt.verifyRecallInput) await attempt.verifyRecallInput(signal);
    this.#io.check(signal);
    const execution = await this.#io.client.transactions.executeRequest(approved.operation.accountId, signed);
    attempt.phase = { kind: 'executed', execution, eligible: false };
    await this.#proveAndSubmit(attempt, signal, progress, worker);
  }

  async retryProof(signal: AbortSignal, progress: Progress): Promise<void> {
    this.#io.check(signal);
    const attempt = this.#attempt;
    if (attempt?.phase.kind !== 'executed' || !attempt.phase.eligible) {
      throw new PilotError('This proof is no longer eligible for retry. Refresh the transaction status.');
    }
    notify(() => progress('proving'));
    this.#io.check(signal);
    await this.#proveAndSubmit(attempt, signal, progress);
  }

  async #proveAndSubmit(attempt: Attempt, signal: AbortSignal, progress: Progress, worker?: Worker): Promise<void> {
    const check = () => this.#io.check(signal);
    if (attempt.phase.kind !== 'executed') throw new Error('Execute the transaction locally before proving it.');
    const phase = attempt.phase;
    const { execution, eligible: retry } = phase;
    const checkInput = attempt.verifyRecallInput ?? (retry && attempt.inputNoteId
      ? (active: AbortSignal) => this.#verifyRetryInput(attempt, active) : undefined);
    check();
    if (checkInput) await checkInput(signal);
    check();
    // Execution or an earlier proof can outlive the order. Recheck the latest saved checkpoint
    // before sharing the witness, without treating a successful save as a broadcast.
    const verify = attempt.verifyCheckpoint;
    if (verify) await whileActive(signal, () => verify(phase.checkpoint ?? attempt.operation, signal));
    check();
    const prover = this.#io.prover;
    const proof = prover.mode === 'local'
      ? await proveLocally(execution, signal, worker)
      : await execution.prove({ prover: TransactionProver.newRemoteProver(prover.url, 35_000n) });
    check();
    const txId = withNativeHandles(own => own(execution.id).toHex());
    // The local worker checks this before returning. Bind remote results before saving an execution or submitting it.
    if (prover.mode !== 'local' && withNativeHandles(own => own(proof.proof.id()).toHex()) !== txId) {
      proof.proof.free?.();
      throw new PilotError('The proof does not match the reviewed execution.');
    }
    const expiration = proof.proof.expirationBlockNumber();
    const operation = Object.freeze({ ...attempt.operation, txId, txExpiresAt: expiration });
    await this.saveOperation(operation, signal);
    phase.checkpoint = operation;
    check();
    // Both the store and the input lookup can outlast the proof or the reservation.
    if (checkInput) await checkInput(signal);
    check();
    if (verify) await whileActive(signal, () => verify(operation, signal));
    check();
    if (await rpcTip(this.#io.rpc) >= expiration) throw new PilotError('The proof expired before submission.');
    check();
    notify(() => progress('submitting'));
    if (verify) await whileActive(signal, () => verify(operation, signal));
    check();
    attempt.operation = operation;
    // From this point on, a local exception cannot establish that the payment failed.
    attempt.phase = { kind: 'tracking' };
    const submission = await proof.submit().catch((error: unknown) => {
      if (this.#attempt === attempt && !signal.aborted && isSubmissionOutcomeUnknown(error, txId)) {
        attempt.phase = { kind: 'uncertain', proof, txId, txExpiresAt: expiration, eligible: false };
      }
      throw error;
    });
    await submission.apply();
    this.#io.check();
    notify(() => progress('confirming'));
  }

  async retrySubmission(expectedTxId: string, active: AbortSignal, progress: Progress,
    sync: (window: 'full' | 'incremental') => Promise<unknown>): Promise<void> {
    const check = () => this.#io.check(active);
    check();
    const attempt = this.#attempt;
    const submission = attempt?.phase.kind === 'uncertain' ? attempt.phase : undefined;
    if (!attempt || !submission || submission.txId !== expectedTxId) {
      throw new PilotError('No matching transaction is available to resend in this session.');
    }
    const requireEligible = () => {
      check();
      if (this.#state.kind === 'confirmed' && this.#state.receipt.proposalId === attempt.operation.proposalId) {
        throw new PilotError('This proposal has already been confirmed. Check its receipt.');
      }
      if (this.#attempt !== attempt || attempt.phase !== submission || !submission.eligible) {
        throw new PilotError('This transaction cannot be resent. Check its status.');
      }
    };
    const checkTip = async () => {
      const tip = await rpcTip(this.#io.rpc);
      check();
      if (tip >= submission.txExpiresAt) {
        attempt.phase = { kind: 'tracking' };
        throw new PilotError('The original proof expired. Check the transaction status.');
      }
      if (tip < attempt.scanFrom - 1) {
        submission.eligible = false;
        throw new PilotError('The RPC head is behind the scanned transaction history. Check its status.');
      }
      return tip;
    };
    // Re-read the complete inclusion window. A restored handle alone never carries a proof.
    await sync('full');
    requireEligible();
    const tip = await checkTip();
    const needsCatchUp = tip >= attempt.scanFrom;
    if (needsCatchUp) {
      // The next sync rechecks the input and account and scans from the existing cursor.
      await sync('incremental');
      requireEligible();
      if (attempt.scanFrom <= tip) {
        submission.eligible = false;
        throw new PilotError('The account has not synchronized through the observed block. Check the transaction status.');
      }
    }
    if (attempt.inputNoteId) await this.#verifyRetryInput(attempt, active);
    if (attempt.verifyRecallInput) await attempt.verifyRecallInput(active);
    check();
    // The chain can advance during either check. Reuse the identical proof only within its lifetime.
    const verify = attempt.verifyCheckpoint;
    if (verify) await whileActive(active, () => verify(attempt.operation, active));
    check();
    if (needsCatchUp || attempt.inputNoteId || attempt.verifyRecallInput || verify) await checkTip();
    check();
    notify(() => progress('submitting'));
    if (verify) await whileActive(active, () => verify(attempt.operation, active));
    check();
    // Spend the single retry before crossing the network, including if its acknowledgement is lost.
    attempt.phase = { kind: 'tracking' };
    // Either delivery may be indexed later. Keep the original window for the next receipt read.
    attempt.scanFrom = attempt.operation.scanFrom;
    const accepted = await submission.proof.submit();
    this.#io.check();
    await accepted.apply();
    this.#io.check();
    notify(() => progress('confirming'));
  }

  async #inputAvailable(attempt: Attempt) {
    if (!attempt.inputNoteId) return true;
    const note = await this.#io.client.notes.get(attempt.inputNoteId);
    try { return Boolean(note?.isAuthenticated() && !note.isConsumed()); }
    finally { note?.free?.(); }
  }

  // A different account may have consumed this note above the local store's sync height.
  async #verifyRetryInput(attempt: Attempt, signal: AbortSignal): Promise<void> {
    if (!attempt.inputNoteId) return;
    this.#io.check(signal);
    const consumed = (): never => {
      attempt.phase = { kind: 'tracking' };
      throw new PilotError('The input note was already consumed. Check the transaction status.');
    };
    const note = await this.#io.client.notes.get(attempt.inputNoteId);
    let hex: string | undefined;
    try {
      this.#io.check(signal);
      if (note?.isConsumed()) consumed();
      if (note?.isAuthenticated()) hex = note.nullifier();
    } finally { note?.free?.(); }
    if (!hex) throw new PilotError('Cannot check the input note. Refresh the transaction status.');
    const nullifier = Word.fromHex(hex);
    try {
      const { scanFrom } = attempt.operation;
      // An inconsistent node response stops this attempt without discarding the retained proof.
      if (await hasSpend(this.#io.rpc, nullifier, scanFrom, () => this.#io.check(signal))) consumed();
    } finally { nullifier.free?.(); }
  }

  #recordConfirmation(attempt: Attempt | undefined, operation: OperationHandle, receipt: Receipt): void {
    if (!attempt || this.#attempt !== attempt) return;
    const active = attempt.operation;
    if (!sameReviewedOperation(active, operation) || active.proposalId !== receipt.proposalId ||
        active.txId !== operation.txId || active.txExpiresAt !== operation.txExpiresAt) return;
    this.#state = { kind: 'confirmed', receipt: { ...receipt } };
  }

  async reconcile(canonical: { nonce: number; commitment: string }, localCommitment: string | undefined, forResubmission: boolean): Promise<void> {
    const attempt = this.#attempt;
    if (!attempt) return;
    const canonicalNonce = canonical.nonce;
    const localTip = await this.#io.client.getSyncHeight();
    const tip = forResubmission ? await rpcTip(this.#io.rpc) : localTip;
    const operation = attempt.operation;
    const previouslyScanned = attempt.scanFrom - 1;
    // Only this in-memory attempt observed execution.id directly before submitting.
    const { delta, chain, result } = await inspectOperation(
      operation, this.#io.guardian, this.#io.rpc, forResubmission ? operation.scanFrom : attempt.scanFrom, { tip, canonicalNonce },
    );
    if (this.#attempt !== attempt) return;
    if (chain && chain.block === undefined) attempt.scanFrom = chain.scannedThrough + 1;
    if (result.status === 'confirmed') {
      this.#recordConfirmation(attempt, operation, result.receipt);
      return;
    }
    if (result.status === 'expired' || result.status === 'replaced') {
      this.#state = result.status === 'expired' ? { kind: 'expired' } : { kind: 'idle' };
      return;
    }
    if (!operation.txId && delta !== undefined && (delta?.proposalId !== operation.proposalId || delta.status === 'discarded' ||
        (operation.approvalExpiresAt !== undefined && tip >= operation.approvalExpiresAt))) {
      // This client did not broadcast. Future prepares still check the authoritative queue.
      this.#state = { kind: 'idle' };
      return;
    }

    // Both retry actions require the same candidate, predecessor account and unspent input.
    // Only resubmission must also rule out a previous delivery of this exact proof.
    const phase = attempt.phase;
    if (phase.kind !== 'executed' && phase.kind !== 'uncertain') return;
    phase.eligible = false;
    if (phase.kind === 'uncertain') {
      if (tip >= phase.txExpiresAt || localTip >= phase.txExpiresAt) {
        attempt.phase = { kind: 'tracking' };
        return;
      }
      if (chain?.scannedThrough !== tip || chain.block !== undefined || tip < Math.max(localTip, operation.scanFrom, previouslyScanned)) return;
    } else if (operation.txId) return;
    if (delta?.proposalId !== operation.proposalId || delta.status !== 'candidate' ||
        canonicalNonce + 1 !== operation.nonce || canonicalWord(canonical.commitment) !== attempt.initialCommitment ||
        localCommitment !== attempt.initialCommitment) return;
    phase.eligible = await this.#inputAvailable(attempt);
  }
}
