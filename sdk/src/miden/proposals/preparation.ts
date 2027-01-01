import type { MidenClient, RpcClient } from '@miden-sdk/miden-sdk';
import type { GuardianHttpClient } from '@openzeppelin/guardian-client';
import type { Multisig, Proposal } from '@openzeppelin/miden-multisig-client';
import type { AccountState } from '../account/state.ts';
import type { createAccountAuthority } from '../guardian/authority.ts';
import { operationDeployment } from '../operation-recovery/deployment.ts';
import type { OperationHandle } from '../operation-recovery/types.ts';
import type { ProvingMode, ProvingServices } from '../proving/policy.ts';
import type { TransactionLifecycle } from '../transactions/lifecycle.ts';
import type { ReviewApproval, ReviewPolicy } from './approval.ts';
import { selectProposal, type StandardIntent } from './selection.ts';

/** A preparation can read the account and stage a review. Signing and submitting stay with the session. */
export type Preparation<Mode extends ProvingMode = ProvingMode> = Readonly<{
  id: string;
  tokenId: string;
  client: MidenClient;
  account: Multisig;
  guardian: GuardianHttpClient;
  rpc: RpcClient;
  config: ProvingServices<Mode>;
  authority: Pick<ReturnType<typeof createAccountAuthority>, 'signal' | 'signer' | 'readOnly'>;
  accountState: Pick<AccountState, 'withReadyAccount' | 'importFoundNotes' | 'guardianCommitment'>;
  approvals: Pick<ReviewApproval, 'retained' | 'stage' | 'requireUnexecutedCreation'>;
  transactions: Pick<TransactionLifecycle, 'pending'>;
  check(signal?: AbortSignal): void;
  prepareNote<T>(signal: AbortSignal, prepare: () => Promise<T>, policy?: ReviewPolicy, scoped?: boolean): Promise<T>;
  prepareReview<T>(prepare: () => Promise<T>): Promise<T>;
}>;

// Capture the method once. Its receiver stays with the app, while the SDK uses
// the copied terms. Leave missing or invalid callbacks to the workflow's own checks.
export function bindOption<Args extends unknown[], Result>(options: object, method: (...args: Args) => Result) {
  return typeof method === 'function' ? method.bind(options) : method;
}

export function proposalFor(io: Preparation, intent: StandardIntent, nonce: number, commitment: string, reusePending = true, signal: AbortSignal) {
  // A native reopen may recover the same published approval after a lost response.
  const retainedId = intent.kind === 'send' ? io.approvals.retained?.id : undefined;
  return selectProposal({
    client: io.client, guardian: io.guardian, account: io.account, rpc: io.rpc,
    signer: io.authority.signer, signal, check: () => io.check(signal),
  }, intent, nonce, commitment, reusePending, retainedId);
}

export function operationFor(io: Preparation, proposal: Proposal, scanFrom: number, approvalExpiresAt?: number): OperationHandle {
  return Object.freeze({
    ...operationDeployment(io.config.network), guardianCommitment: io.accountState.guardianCommitment,
    accountId: io.id, proposalId: proposal.id, nonce: proposal.nonce, scanFrom, approvalExpiresAt,
  });
}
