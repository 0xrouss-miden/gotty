import type { MidenNetworkName } from '../network.ts';
import type { RpcClient } from '@miden-sdk/miden-sdk';
import type { GuardianHttpClient } from '@openzeppelin/guardian-client';
import { sessionSignal } from '../../lifetime.ts';
import type { AccountState } from '../account/state.ts';
import type { createAccountAuthority } from '../guardian/authority.ts';
import { guardGuardianRead } from '../guardian/client-compat.ts';
import { AccountConflictError, PilotError } from '../errors.ts';
import type { AccountObserver } from '../account/observer.ts';
import { readOperationHandle } from '../operation-recovery/handle.ts';
import type { OperationHandle } from '../operation-recovery/types.ts';
import { requestCandidateAbandonment, waitForCandidateRequest } from './abandonment.ts';
import { candidateOperation, readCandidateCheckpoint } from './checkpoint.ts';
import { inspectCandidateEvidence, sameCandidate } from './evidence.ts';
import type {
  AcknowledgedCheckpoint, CandidateAbandonmentCheckpoint, CandidateAbandonmentOptions, CandidateAbandonmentRequest,
  CandidateAbandonmentStatus, CandidateIdentity, ExpiredCandidateInspection, ExpiredCandidateReview,
} from './types.ts';

type RecoveryServices = Pick<AccountObserver<unknown>, 'read' | 'exclusive'> & {
  network: MidenNetworkName;
  accountId: string;
  accountState: Pick<AccountState, 'guardianCommitment' | 'matchesCandidateAccount'>;
  authority: Pick<ReturnType<typeof createAccountAuthority>, 'signal' | 'signer' | 'readOnly'>;
  guardianUrl: string;
  guardian: GuardianHttpClient;
  rpc: RpcClient;
  check: (signal: AbortSignal) => void;
  verifyNetwork: (signal: AbortSignal) => Promise<string>;
};

/** A checkpoint is portable. Permission to request abandonment and evidence of dispatch belong to one open session. */
export class CandidateRecovery {
  readonly #io: RecoveryServices;
  #review?: ExpiredCandidateReview;
  #acknowledged?: AcknowledgedCheckpoint;

  constructor(services: RecoveryServices) {
    this.#io = services;
  }

  close(): void {
    this.#review = undefined;
    this.#acknowledged = undefined;
  }

  /** Inspect the original proposal, including from a handle saved on an earlier device. */
  inspect(saved: OperationHandle, { signal: caller }: { signal?: AbortSignal } = {}): Promise<ExpiredCandidateInspection> {
    const signal = sessionSignal(this.#io.authority.signal, caller);
    const operation = readOperationHandle(saved, this.#io.accountId, this.#io.accountState.guardianCommitment, this.#io.network);
    return this.#io.read(async () => {
      const result = await this.#evidence(operation, signal);
      this.#io.check(signal);
      this.#review = result.status === 'eligible' ? result.review : undefined;
      return result;
    }, signal);
  }

  /** The wallet owner can request quarantine once for a review issued by this session. */
  async requestAbandonment(review: ExpiredCandidateReview, options: CandidateAbandonmentOptions): Promise<CandidateAbandonmentRequest> {
    const { signal: caller, saveCheckpoint } = options;
    const signal = sessionSignal(this.#io.authority.signal, caller);
    this.#io.check(signal);
    if (!review || review !== this.#review) throw new PilotError('Inspect the current candidate before requesting its abandonment.');
    if (options.acceptDependentOperationRisk !== true) {
      throw new PilotError('Confirm that a dependent operation added by another device could lose its previous account state.');
    }
    if (typeof saveCheckpoint !== 'function') throw new TypeError('Supply a durable checkpoint writer for this request.');
    const writeCheckpoint = saveCheckpoint.bind(options);
    // Consume before reserving the account. A second call must never reuse this review.
    this.#review = undefined;
    const operation = candidateOperation(review);
    return waitForCandidateRequest(signal, onDispatch => this.#io.exclusive(async () => {
      const check = () => this.#io.check(signal);
      const revalidate = async () => {
        check();
        await this.#io.verifyNetwork(signal);
        check();
        const current = await this.#io.authority.readOnly(() => this.#evidence(operation, signal, review));
        check();
        if (current.status !== 'eligible' || !sameCandidate(current.review, review)) throw new AccountConflictError('account_state_changed');
      };
      const result = await requestCandidateAbandonment({
        guardianUrl: this.#io.guardianUrl, signer: this.#io.authority.signer, review, signal,
        saveCheckpoint: writeCheckpoint, revalidate, check, onDispatch,
      });
      if (result.status === 'acknowledged' && !this.#io.authority.signal.aborted) this.#acknowledged = result.checkpoint;
      return result;
    }, { preserveOutcomeOnClose: true, drainOnAbort: signal }));
  }

  /** Check a portable request without obtaining another owner signature. */
  status(saved: CandidateAbandonmentCheckpoint, { signal: caller }: { signal?: AbortSignal } = {}): Promise<CandidateAbandonmentStatus> {
    const signal = sessionSignal(this.#io.authority.signal, caller);
    const checkpoint = readCandidateCheckpoint(saved, this.#io.accountId, this.#io.accountState.guardianCommitment, this.#io.network);
    const operation = candidateOperation(checkpoint);
    return this.#io.read(async () => {
      const result = await this.#evidence(operation, signal, checkpoint);
      this.#io.check(signal);
      if (result.status === 'notExpired') return { status: 'inconclusive', reason: 'The chain tip has not passed the signed expiry.' };
      if (result.status !== 'eligible') return result;
      const acknowledged = this.#acknowledged;
      if (!acknowledged || !sameCandidate(acknowledged, result.review)) return { status: 'requestUnconfirmed' };
      if (acknowledged.guardianState !== 'pending') return { status: 'inconclusive', reason: 'Guardian returned a resolved request but still lists its candidate.' };
      return { status: 'waiting' };
    }, signal);
  }

  #evidence(operation: OperationHandle, signal: AbortSignal, expected?: CandidateIdentity): Promise<ExpiredCandidateInspection> {
    const check = () => this.#io.check(signal);
    check();
    const { guardian, rpc, accountState } = this.#io;
    return guardGuardianRead(guardian, check, () => inspectCandidateEvidence({
      guardian, rpc, checkAccount: account => accountState.matchesCandidateAccount(account), check,
    }, operation, expected));
  }
}
