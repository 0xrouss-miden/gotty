import { Endpoint, RpcClient, type Account, type MidenClient } from '@miden-sdk/miden-sdk';
import { GuardianHttpError, type GuardianHttpClient, type Signer } from '@openzeppelin/guardian-client';
import { whileActive } from '../../lifetime.ts';
import { withPublicClient } from '../account/services.ts';
import { syncPublicChain, verifyGuardian, verifyRpc } from '../account/verify.ts';
import { AccountConflictError, PilotError } from '../errors.ts';
import { guardGuardianRegistration } from '../guardian/client-compat.ts';
import { withNativeHandles } from '../native-handles.ts';
import type { NetworkProfile } from '../network.ts';
import { scanOperation } from '../operation-recovery/chain.ts';
import { operationDeployment } from '../operation-recovery/deployment.ts';
import { decodeBackup, guardianIdentity, readBackup, type VerifiedBackup } from './checkpoint.ts';
import type { GuardianSwitchRecovery, GuardianSwitchStatus } from './types.ts';
import { restoreNotes } from './notes.ts';
import { accountProof } from '../account/commitment.ts';
import { requirePolicy } from './verify.ts';

/** Use only the node. Either Guardian can be down during reconciliation. */
export async function inspectChange(config: NetworkProfile, bytes: Uint8Array, signal: AbortSignal): Promise<GuardianSwitchStatus> {
  const saved = await readBackup(bytes, config);
  return withPublicClient(config, signal, async (client, active) => {
    const check = () => active.throwIfAborted();
    await syncPublicChain(client);
    await verifyRpc(client, config, check, true);
    return statusOf(config, saved, check);
  });
}

async function statusOf(config: NetworkProfile, backup: VerifiedBackup, check: () => void): Promise<GuardianSwitchStatus> {
  const { data, anchor, preState, postState, proposalId, approvalExpiresAt } = backup;
  const { accountId, txId, txExpiresAt, nonce } = data;
  const rpc = new RpcClient(new Endpoint(config.rpcUrl));
  try {
    check();
    const header = await rpc.getBlockHeaderByNumber(anchor.block);
    const matches = withNativeHandles(own => own(header).blockNum() === anchor.block && own(header.commitment()).toHex() === anchor.commitment);
    check();
    if (!matches) throw new PilotError('The signed block does not match this network.');
    const current = await accountProof(rpc, accountId, check);
    if (current.block < anchor.block) throw new PilotError('Wait for the RPC to catch up with the signed block.');
    const evidence = await scanOperation(rpc, { ...operationDeployment(config.network), accountId, nonce, txId,
      guardianCommitment: data.previous.guardianCommitment, proposalId, scanFrom: anchor.block, approvalExpiresAt, txExpiresAt },
    anchor.block + 1, current.block);
    check();
    if (!evidence) throw new PilotError('Could not verify the switch transaction history.');
    const { block } = evidence;
    if (block !== undefined) {
      // decodeBackup derives the exact tx ID from both account states. A later payment can make
      // historical proofs unavailable. Verify today's state again before registration or note import.
      if (current.commitment === preState) throw new AccountConflictError('account_state_changed');
      return { status: 'included', txId, accountId, block };
    }
    if (current.commitment === preState) return {
      status: current.block > txExpiresAt && evidence.scannedThrough >= txExpiresAt ? 'expired' : 'pending', txId, accountId,
    };
    if (current.commitment === postState) return { status: 'pending', txId, accountId };
    return { status: 'superseded', txId, accountId };
  } finally { rpc.free?.(); }
}

/** An explicit switch backup selects the original account. It can never enter account creation or proposal signing. */
export async function verifyRecovery(config: NetworkProfile, recovery: GuardianSwitchRecovery, signer: Signer,
  requested: string | undefined, check: () => void) {
  const backup = await decodeBackup(recovery.checkpoint, config, recovery.restore ?? 'target');
  if (signer.scheme !== 'ecdsa' || backup.owner !== signer.commitment.toLowerCase() ||
      (requested !== undefined && requested !== backup.data.accountId)) {
    throw new PilotError('The Guardian backup belongs to a different wallet or account.');
  }
  if (recovery.restore === 'previous') {
    // A competing canonical payment can consume the same nonce. In that case recover only notes,
    // from a freshly loaded, chain-verified account still controlled by the original owner and Guardian.
    if (backup.phase === 'before-submission') {
      const result = await statusOf(config, backup, check);
      if (result.status !== 'expired' && result.status !== 'superseded') {
        throw new PilotError('Check the submitted Guardian change. Expiry has not been verified.');
      }
    }
    const rpc = new RpcClient(new Endpoint(config.rpcUrl));
    try {
      const proof = await accountProof(rpc, backup.data.accountId, check);
      if (proof.block < backup.anchor.block || (proof.block === backup.anchor.block && proof.commitment !== backup.preState)) {
        throw new AccountConflictError('account_state_changed');
      }
      return { ...backup, restore: 'previous' as const, block: proof.block };
    } finally { rpc.free?.(); }
  }
  if (backup.phase !== 'before-submission') throw new PilotError('Use the before-submission backup for this change.');
  const status = await statusOf(config, backup, check);
  if (status.status !== 'included') throw new PilotError('Check the original Guardian change before reconnecting. Its inclusion is unverified.');
  return { ...backup, restore: 'target' as const, block: status.block, confirm: recovery.confirmRegistration };
}

export type Recovery = Awaited<ReturnType<typeof verifyRecovery>>;

/** A former Guardian can still list an account while its release sweep is pending.
 * A timeout or malformed response never authorizes registration. */
export async function needsRegistration(saved: Extract<Recovery, { restore: 'target' }>, guardian: GuardianHttpClient, check: () => void) {
  const { accountId, nonce } = saved.data;
  check();
  let head;
  try { head = await guardian.getCanonicalNonce(accountId); }
  catch (error) {
    check();
    if (error instanceof GuardianHttpError && (error.code === 'account_released' || error.code === 'account_not_found')) return true;
    throw error;
  }
  check();
  if (!head || head.accountId !== accountId || !Number.isSafeInteger(head.nonce) || head.nonce < 0 ||
      !/^0x[0-9a-f]{64}$/.test(head.commitment)) throw new AccountConflictError('account_state_changed');
  if (head.nonce === nonce && head.commitment !== saved.postState) throw new AccountConflictError('account_state_changed');
  return head.nonce < nonce;
}

export async function registerTarget(saved: Extract<Recovery, { restore: 'target' }>, guardian: GuardianHttpClient, config: NetworkProfile,
  client: MidenClient, signal: AbortSignal, check: () => void) {
  const { accountId, network, genesisCommitment, previous, target, notes, result, txId } = saved.data;
  const verify = async () => {
    check();
    await verifyGuardian(guardian, config, 'ecdsa', check);
    await verifyRpc(client, config, check);
    const rpc = new RpcClient(new Endpoint(config.rpcUrl));
    try {
      const current = await accountProof(rpc, accountId, check);
      if (current.block < saved.block || current.commitment !== saved.postState) throw new AccountConflictError('account_state_changed');
    } finally { rpc.free?.(); }
    check();
  };
  await verify();
  const consent = Object.freeze({ accountId, network, genesisCommitment, previous: guardianIdentity(previous),
    target: guardianIdentity(target), txId, block: saved.block, noteCount: notes.length,
    receives: 'private-account-state-and-owner-commitment' as const });
  if (await whileActive(signal, () => saved.confirm(consent, signal)) !== true) throw new PilotError('Guardian registration declined.');
  await verify();
  const response = await guardGuardianRegistration(guardian, verify, () => guardian.configure({
    accountId, auth: { MidenEcdsa: { cosigner_commitments: [saved.owner] } }, initialState: { accountId, data: result },
  }));
  check();
  if (response.success !== true) throw new PilotError('Guardian did not confirm registration. Keep the backup and reconnect with the same account.');
}

export async function restoreAccount(saved: Recovery, account: Account, client: MidenClient, config: NetworkProfile, check: () => void) {
  check();
  const { accountId, nonce, notes } = saved.data;
  const loaded = withNativeHandles(own => ({
    nonce: Number(own(account.nonce()).asInt()), commitment: own(account.to_commitment()).toHex(),
  }));
  const wrongState = saved.restore === 'previous'
    ? loaded.nonce < nonce - 1 || (loaded.nonce === nonce - 1 && loaded.commitment !== saved.preState)
    : loaded.nonce < nonce || (loaded.nonce === nonce && loaded.commitment !== saved.postState);
  if (wrongState || requirePolicy(account, accountId, config.guardianCommitment, loaded.nonce) !== saved.owner) {
    throw new AccountConflictError('account_state_changed');
  }
  const rpc = new RpcClient(new Endpoint(config.rpcUrl));
  try {
    const current = await accountProof(rpc, accountId, check);
    if (current.block < saved.block || current.commitment !== loaded.commitment) throw new AccountConflictError('account_state_changed');
  } finally { rpc.free?.(); }
  await restoreNotes(client, notes, check);
}
