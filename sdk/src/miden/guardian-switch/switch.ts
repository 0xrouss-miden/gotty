import { Account, TransactionProver, type MidenClient, type RpcClient } from '@miden-sdk/miden-sdk';
import { GuardianHttpClient, GuardianHttpError } from '@openzeppelin/guardian-client';
import { buildUpdateGuardianTransactionRequest, executeForSummaryAtTip, Multisig } from '@openzeppelin/miden-multisig-client';
import { base64 } from '@scure/base';
import { whileActive } from '../../lifetime.ts';
import { type AccountState } from '../account/state.ts';
import { verifyGuardian, verifyServices } from '../account/verify.ts';
import { AccountConflictError, PilotError } from '../errors.ts';
import type { createAccountAuthority } from '../guardian/authority.ts';
import { guardGuardianRead, secureGuardian } from '../guardian/client-compat.ts';
import { nativeHandleScope } from '../native-handles.ts';
import type { NetworkProfile } from '../network.ts';
import { rpcTip } from '../operation-recovery/chain.ts';
import { proveLocally, startLocalProver } from '../proving/local-prover.ts';
import type { ProvingMode, ProvingServices } from '../proving/policy.ts';
import { transactionIdFromDelta } from '../transactions/id.ts';
import { reportMissingFee } from '../transactions/missing-fee.ts';
import { guardianIdentity, saveBackup, selectTarget, type Backup } from './checkpoint.ts';
import { collectNotes, validateNotes } from './notes.ts';
import type { GuardianSwitchOptions, GuardianSwitchReview, GuardianSwitchSubmission } from './types.ts';
import { accountProof } from '../account/commitment.ts';
import { checkSummary, requirePolicy } from './verify.ts';

type Services<Mode extends ProvingMode> = {
  accountId: string;
  feeFaucetId: string;
  state: AccountState;
  config: NetworkProfile & ProvingServices<Mode>;
  client: MidenClient;
  guardian: GuardianHttpClient;
  rpc: RpcClient;
  authority: ReturnType<typeof createAccountAuthority>;
  signal: AbortSignal;
  retire(): void;
};

async function unchanged(io: Services<ProvingMode>, target: NetworkProfile, commitment: string,
  nonce: number, anchor: { block: number; commitment: string }, expires: number, check: () => void) {
  const { accountId, guardian, rpc, client, authority, config } = io;
  check();
  await verifyServices(client, guardian, config, 'ecdsa', check);
  await verifyGuardian(secureGuardian(new GuardianHttpClient(target.guardianUrl), io.signal), target, 'ecdsa', check);
  const proof = await accountProof(rpc, accountId, check);
  if (proof.commitment !== commitment || proof.block < anchor.block) throw new AccountConflictError('account_state_changed');
  const bound = await rpc.getBlockHeaderByNumber(anchor.block);
  try {
    check();
    const hash = bound.commitment();
    try {
      if (bound.blockNum() !== anchor.block || hash.toHex() !== anchor.commitment) throw new AccountConflictError('account_state_changed');
    } finally { hash.free?.(); }
  } finally { bound.free?.(); }
  await authority.readOnly(async () => {
    const tail = await guardian.getStateTail(accountId);
    check();
    if (tail.queue.length || !tail.acceptsSubmissions) throw new AccountConflictError('account_busy');
    if (tail.state.accountId !== accountId || tail.state.commitment !== commitment) throw new AccountConflictError('account_state_changed');
    const head = await guardian.getCanonicalNonce(accountId);
    check();
    if (head.accountId !== accountId || head.nonce !== nonce || head.commitment !== commitment) throw new AccountConflictError('account_state_changed');
    await requireEmptyQueue(guardian, accountId, check);
  });
  const tip = await rpcTip(rpc);
  check();
  if (tip < anchor.block || tip >= expires) throw new PilotError('The Guardian change is outside its approval window.');
}

async function requireEmptyQueue(guardian: GuardianHttpClient, id: string, check: () => void) {
  const pending = await guardian.getDeltaProposals(id);
  check();
  // Pending proposals can hold the only copy of a private input. Neither an outage nor a parse error means empty.
  if (!Array.isArray(pending) || pending.length) throw new PilotError('Resolve the pending Guardian proposals and preserve their notes before switching.');
}

export async function switchGuardian<Mode extends ProvingMode>(io: Services<Mode>, options: GuardianSwitchOptions<Mode>): Promise<GuardianSwitchSubmission> {
  const { authority, signal, state, config, guardian, client, accountId } = io;
  const check = () => { signal.throwIfAborted(); authority.assertActive(); };
  check();
  const target = selectTarget(config, options.target);
  if (authority.signer.scheme !== 'ecdsa') throw new PilotError('Guardian changes require an ECDSA owner.');
  return guardGuardianRead(guardian, check, async () => {
    await verifyServices(client, guardian, config, 'ecdsa', check);
    await verifyGuardian(secureGuardian(new GuardianHttpClient(target.guardianUrl), io.signal), target, 'ecdsa', check);
    await authority.readOnly(() => requireEmptyQueue(guardian, accountId, check));
    if (!await state.importFoundNotes()) throw new PilotError('Finish recovering earlier payments before changing Guardian.');
    check();
    // sync() also reads Note Transport and rejects an incomplete sync. There is no chain-only fallback here.
    (await client.sync()).free?.();
    check();
    const notes = await collectNotes(client, check);
    validateNotes(notes);
    // Do not allow the old session's read path to silently request new wallet authorization.
    const snapshot = await authority.readOnly(() => state.withReadyAccount(signal, async ({ local, nonce, localCommitment }) =>
      ({ bytes: Uint8Array.from(local.serialize()), nonce, localCommitment })));
    check();
    const local = Account.deserialize(snapshot.bytes);
    try { return await executeChange(io, options, target, local, snapshot.nonce + 1, snapshot.localCommitment, notes, check); }
    finally { local.free?.(); }
  });
}

/** The pinned SDK optionally looks up a served proposal even when imported offline. This one was never published.
 * Keep its ID private. The old account, chain commitment and absence of pending proposals are verified independently.
 */
class OfflineSwitch extends GuardianHttpClient {
  override async getDeltaProposal(): Promise<never> {
    throw new GuardianHttpError(404, 'Not found', JSON.stringify({
      code: 'proposal_not_found', message: 'Local proposal', meta: { retryable: false },
    }));
  }
}

async function executeChange<Mode extends ProvingMode>(io: Services<Mode>, options: GuardianSwitchOptions<Mode>,
  target: NetworkProfile, local: Account, nonce: number, initial: string, notes: string[], check: () => void): Promise<GuardianSwitchSubmission> {
  const { client, authority, signal, accountId, feeFaucetId, config } = io;
  const { network, genesisCommitment } = config;
  check();
  const owner = requirePolicy(local, accountId, config.guardianCommitment, nonce - 1);
  if (owner !== authority.signer.commitment.toLowerCase() || owner === target.guardianCommitment) {
    throw new PilotError('The owner and both Guardians must be distinct.');
  }
  const scope = nativeHandleScope(), { own } = scope;
  let worker: Worker | undefined;
  try {
    const built = await buildUpdateGuardianTransactionRequest(client, target.guardianCommitment,
      { accountId, signatureScheme: 'ecdsa', approvalExpirationDelta: 32 });
    own(built.request);
    own(built.salt);
    check();
    const summary = own(await reportMissingFee(executeForSummaryAtTip(client, accountId, built.request)));
    check();
    const { anchor, proposalId, fee, approvalExpiresAt } = checkSummary(summary, accountId, target.guardianCommitment, feeFaucetId);
    const recheck = () => unchanged(io, target, initial, nonce - 1, anchor, approvalExpiresAt, check);
    await recheck();
    const review: GuardianSwitchReview<Mode> = Object.freeze({
      accountId, network, genesisCommitment, previous: guardianIdentity(config), target: guardianIdentity(target),
      nonce, noteCount: notes.length, proposalId, fee, feeFaucetId, approvalExpiresAt,
      feeDecimals: config.tokenDecimals, rpcUrl: config.rpcUrl, prover: Object.freeze({ ...config.prover }),
      migratesHistory: false, canRecallPreviousPayments: false,
    });
    if (await whileActive(signal, () => options.confirmSwitch(review, signal)) !== true) throw new PilotError('Guardian change declined.');
    check();
    const txSummary = base64.encode(Uint8Array.from(summary.serialize()));
    const backup: Backup = { version: 1, network, genesisCommitment, previous: review.previous, target: review.target,
      accountId, feeFaucetId, nonce, account: base64.encode(Uint8Array.from(local.serialize())), summary: txSummary, notes };
    await saveBackup(backup, proposalId, options.saveCheckpoint, signal);
    check();
    if (config.prover.mode === 'local') worker = await startLocalProver(signal);
    // Keep the unpublished proposal and its signature out of the payment session's proposal cache.
    const account = new Multisig(local, { threshold: 1, signerCommitments: [owner], signatureScheme: 'ecdsa',
      guardianCommitment: config.guardianCommitment }, new OfflineSwitch(config.guardianUrl), authority.signer, client, accountId, config.rpcUrl);
    const imported = await account.importProposal(JSON.stringify({
      accountId, nonce, commitment: proposalId, txSummaryBase64: txSummary, signatures: [],
      metadata: { proposalType: 'switch_guardian', newGuardianEndpoint: target.guardianUrl, newGuardianPubkey: target.guardianCommitment,
        boundBlockNum: anchor.block, saltHex: built.salt.toHex(), requiredSignatures: 1 },
    }));
    check();
    if (imported.id !== proposalId || imported.txSummary !== txSummary || imported.nonce !== nonce) {
      throw new PilotError('The Guardian proposal changed during preparation.');
    }
    await authority.approve({ commitment: proposalId, accountId, txSummary, guardianEndpoint: config.guardianUrl }, signal,
      () => account.signProposalOffline(proposalId), recheck);
    check();
    const request = own(await authority.readOnly(() => account.createTransactionProposalRequest(proposalId)));
    check();
    const execution = await client.transactions.executeRequest(accountId, request);
    check();
    const tx = own(execution.result.executedTransaction());
    const next = own(local.applyPatch(own(tx.accountPatch())));
    const txId = own(execution.id).toHex(), result = own(next.to_commitment()).toHex();
    if (requirePolicy(next, accountId, target.guardianCommitment, nonce) !== owner ||
        own(own(tx.initialAccountHeader()).to_commitment()).toHex() !== initial ||
        own(own(tx.finalAccountHeader()).to_commitment()).toHex() !== result ||
        own(own(next.code()).commitment()).toHex() !== own(own(local.code()).commitment()).toHex() ||
        transactionIdFromDelta(nonce, initial, result, summary) !== txId) {
      throw new PilotError('The executed Guardian change differs from the review.');
    }
    check();
    if (config.prover.mode !== 'local') await recheck();
    const proof = config.prover.mode === 'local' ? await proveLocally(execution, signal, worker)
      : await execution.prove({ prover: TransactionProver.newRemoteProver(config.prover.url, 35_000n) });
    const txExpiresAt = own(proof.proof).expirationBlockNumber();
    check();
    if (own(proof.proof.id()).toHex() !== txId || txExpiresAt !== approvalExpiresAt) {
      throw new PilotError('The Guardian proof differs from the review.');
    }
    // A chain sync during signature verification can discover additional notes. Never retire a store with an unsaved file.
    const finalNotes = await collectNotes(client, check);
    validateNotes(finalNotes);
    if (notes.length !== finalNotes.length || notes.some((file, i) => file !== finalNotes[i])) {
      throw new PilotError('The unspent notes changed. Check the latest account and review the Guardian change again.');
    }
    await saveBackup({ ...backup, result: base64.encode(Uint8Array.from(next.serialize())), txId, txExpiresAt },
      proposalId, options.saveCheckpoint, signal);
    await recheck();
    check();
    // After this boundary, only chain evidence can resolve the switch. No signature or transaction is ever replayed.
    try {
      const sent = proof.submit();
      io.retire();
      await sent;
      return { status: 'submitted', txId, txExpiresAt };
    } catch {
      io.retire();
      return { status: 'unknown', txId, txExpiresAt };
    }
  } finally {
    worker?.terminate();
    scope.close();
  }
}
