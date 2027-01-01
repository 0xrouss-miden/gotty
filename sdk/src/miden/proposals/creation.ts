import { AccountConflictError, PilotError } from '../errors.ts';
import { rpcTip } from '../operation-recovery/chain.ts';
import { readOperationHandle } from '../operation-recovery/handle.ts';
import type { OperationHandle } from '../operation-recovery/types.ts';
import { readMakerApproval, type ReviewedProposal } from './local.ts';
import type { Preparation } from './preparation.ts';

export function readCreationApproval(io: Preparation, saved: OperationHandle): OperationHandle {
  const operation = readOperationHandle(saved, io.id, io.accountState.guardianCommitment, io.config.network);
  // Some status handles omit the height. A creation backup always captured it before the first signature.
  if (operation.approvalExpiresAt === undefined || operation.txId !== undefined) {
    throw new PilotError('Check the saved operation first. To restore a signature, use its original handle with the approval expiry and no transaction ID.');
  }
  return operation;
}

type Creation = { draft: ReviewedProposal; boundBlock: number; expiresAt: number };

/** Rebuild the original creation from the saved files, then verify its signature and bound window before staging. */
export async function restoreCreation<T extends Creation>(io: Preparation, operation: OperationHandle, nextNonce: number,
  signal: AbortSignal, restore: (summary: string) => Promise<T>): Promise<T> {
  if (operation.nonce !== nextNonce) throw new AccountConflictError('account_state_changed');
  await io.approvals.requireUnexecutedCreation(operation, signal);
  const delta = await io.guardian.getDeltaProposal(io.id, operation.proposalId);
  io.check(signal);
  const built = await restore(delta.deltaPayload.txSummary.data);
  io.check(signal);
  if (operation.scanFrom !== built.boundBlock || operation.approvalExpiresAt !== built.expiresAt) {
    throw new PilotError('The saved operation does not match the approval window.');
  }
  await readMakerApproval(built.draft, delta, io.authority.signer);
  io.check(signal);
  if (await rpcTip(io.rpc) >= built.expiresAt) throw new PilotError('This creation approval expired. Check its status.');
  io.check(signal);
  built.draft.published = true;
  return built;
}
