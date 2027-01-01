import type { MidenClient } from '@miden-sdk/miden-sdk';
import { GuardianHttpError, type SessionGrantFields, type Signer } from '@openzeppelin/guardian-client';
import { AccountInspector, type Multisig, type MultisigClient } from '@openzeppelin/miden-multisig-client';
import { guardianEnvironment, type NetworkProfile } from '../network.ts';
import type { GuardianSwitchRecovery } from '../guardian-switch/types.ts';
import { guardGuardianRegistration } from '../guardian/client-compat.ts';
import { checkInitialState } from './commitment.ts';
import { verifyServices } from './verify.ts';
import { accountId } from '../address.ts';
import type { createAccountAuthority } from '../guardian/authority.ts';
import { withNativeHandles } from '../native-handles.ts';
import { AccountConflictError, AccountSelectionRequiredError, PilotError } from '../errors.ts';
import { whileActive } from '../../lifetime.ts';
import type { Hint, Reconnection } from '../../evm/reconnect.ts';
import { notify } from '../../notifications.ts';
import type { AccountSelection, Progress } from './types.ts';

export async function chooseAccount(
  compatibleIds: readonly string[], { accountId, selectAccount }: AccountSelection, signal: AbortSignal,
): Promise<string> {
  signal.throwIfAborted();
  if (!compatibleIds.length) throw new PilotError('This wallet has no Miden account with a compatible signing policy.');
  const choices = Object.freeze([...compatibleIds].sort());
  let selected = accountId;
  if (selected === undefined) {
    if (choices.length === 1) return choices[0];
    if (!selectAccount) throw new AccountSelectionRequiredError(choices);
    selected = await whileActive(signal, () => selectAccount(choices, signal));
  }
  signal.throwIfAborted();
  const match = choices.find(id => id.toLowerCase() === selected?.toLowerCase());
  if (!match) throw new PilotError('The selected Miden account is unavailable for this wallet.');
  return match;
}

export function supportsSigner(policy: Pick<Multisig, 'threshold' | 'signers'>, signer: Signer): boolean {
  const [approver] = policy.signers;
  return policy.threshold === 1 && policy.signers.length === 1 && approver.scheme === signer.scheme &&
    approver.commitment.toLowerCase() === signer.commitment.toLowerCase();
}

// The multisig client exposes the requested ID separately from the account it decoded.
function matchesAccount(account: Multisig, selected: string, signer: Signer, storeId: string): boolean {
  return account.accountId === selected && withNativeHandles(own => own(account.account.id()).toString()) === selected &&
    supportsSigner(account, signer) && account.guardianScheme === signer.scheme && storeId === account.guardianCommitment.toLowerCase() + ':' + signer.commitment.toLowerCase();
}

async function selectExistingAccount(
  client: MultisigClient, signer: Signer, ids: string[], selection: AccountSelection, signal: AbortSignal, commitment: string,
): Promise<string> {
  let candidates = ids;
  if (ids.length > 1 && selection.accountId === undefined) {
    // Lookup returns only IDs. Inspect each policy before offering a choice, and import only the chosen account.
    const compatible = await Promise.all(ids.map(async id => {
      const state = await client.guardianClient.getState(id);
      try {
        const policy = AccountInspector.fromBase64(state.stateJson.data);
        return policy.guardianCommitment?.toLowerCase() === commitment && policy.guardianScheme === signer.scheme && policy.numSigners === 1 && supportsSigner(policy, signer);
      } catch {
        return false; // An unsupported account layout cannot authorize this session.
      }
    }));
    candidates = ids.filter((_, index) => compatible[index]);
  }
  return chooseAccount(candidates, selection, signal);
}

export { checkGuardianStatus } from './verify.ts';

export async function accountSeed(config: NetworkProfile, signer: string) {
  // The legacy seed is part of every existing Testnet account's recovery path.
  const domain = config.network === 'testnet' ? 'gotty:testnet:v1' : `gotty:mainnet:v2:${config.genesisCommitment}`;
  const identity = new TextEncoder().encode(`${domain}:${signer}:${config.guardianCommitment}`);
  return new Uint8Array(await crypto.subtle.digest('SHA-256', identity));
}

/** Resolve exactly one Guardian account for this EVM identity before exposing the wallet. */
export async function openAccount(
  client: MidenClient, multisigs: MultisigClient, authority: ReturnType<typeof createAccountAuthority>,
  config: NetworkProfile, selection: AccountSelection, progress: Progress, reconnect?: Reconnection, recovery?: GuardianSwitchRecovery,
) {
  const { signer, signal, assertActive: assertSession } = authority;
  const guardian = multisigs.guardianClient;
  notify(() => progress('guardian'));
  assertSession();
  const explicit = selection.accountId === undefined ? undefined : accountId(selection.accountId, config.network);
  await verifyServices(client, guardian, config, signer.scheme, assertSession, true);
  assertSession();
  const restored = recovery && await (await import('../guardian-switch/recovery.ts'))
    .verifyRecovery(config, recovery, signer, explicit, assertSession);
  const requested = restored?.data.accountId ?? explicit;
  assertSession();
  const { guardianCommitment: commitment } = config;
  const expectedGrant = commitment + ':' + signer.commitment.toLowerCase();
  const grantOptions = {
    ttlSeconds: 3600, onEnded: authority.onGrantEnded, store: reconnect?.store,
    // Preserve the upstream requirement for explicit human confirmation on raw-hash signers.
    confirm: signer.requestAuthFormat !== 'eip712' ? undefined : (grant: SessionGrantFields) => {
      assertSession();
      return grant.guardianCommitment === commitment && grant.network === guardianEnvironment(config.network) &&
        grant.signerCommitment === signer.commitment;
    },
  };
  const requireGrant = (storeId: string) => {
    assertSession();
    if (storeId !== expectedGrant) throw new PilotError('The session grant belongs to a different Guardian or wallet.');
  };
  guardian.setSigner(signer);
  const known = restored ? undefined : reconnect?.hint;
  if (known && reconnect && (requested === undefined || requested === known.accountId)) {
    notify(() => progress('recovery'));
    assertSession();
    const resumed = reconnect.store && await multisigs.resumeSession(signer, reconnect.store, { onEnded: authority.onGrantEnded });
    assertSession();
    const grant = resumed || await multisigs.startSession(signer, grantOptions);
    requireGrant(grant.storeId);
    // A cached ID is only a hint. Load through Guardian, retaining its on-chain state checks.
    // A revoked grant must never silently turn this read into a fresh wallet prompt.
    const account = await authority.readOnly(() => multisigs.load(known.accountId, signer)).catch(error => {
      // A timeout or service failure says nothing about the identity saved by the host.
      if (!signal.aborted && error instanceof GuardianHttpError &&
          (error.code === 'account_not_found' || error.code === 'account_released' ||
           error.code === 'signer_not_authorized' || error.code === 'invalid_account_id')) reconnect.forget();
      throw error;
    });
    assertSession();
    if (!matchesAccount(account, known.accountId, signer, grant.storeId)) {
      reconnect.forget();
      throw new PilotError('This account does not match the selected wallet and Guardian. Reconnect to check available accounts.');
    }
    await checkInitialState(account.account, config.rpcUrl, assertSession);
    assertSession();
    return { account, recovered: true, remembered: known };
  }
  const lookup = async () => {
    const { accounts } = await guardian.lookupAccountByKeyCommitment(signer.commitment);
    assertSession();
    const ids = [...new Set(accounts.map(match => accountId(match.accountId, config.network)))];
    // A later reload without an explicit ID must offer the chooser again.
    if (ids.length > 1) reconnect?.forget('multiple');
    return ids;
  };
  let ids = await lookup();
  assertSession();

  let created: Multisig | undefined;
  const listed = restored && ids.includes(restored.data.accountId);
  if (restored?.restore === 'target' && !listed) {
    const { registerTarget } = await import('../guardian-switch/recovery.ts');
    await registerTarget(restored, guardian, config, client, signal, assertSession);
    ids = await lookup();
    assertSession();
  }
  if (requested !== undefined && !ids.includes(requested)) {
    throw new PilotError('The selected Miden account is unavailable for this wallet.');
  }
  if (ids.length) {
    notify(() => progress('recovery'));
    assertSession();
  } else {
    const seed = await accountSeed(config, signer.commitment);
    assertSession();
    const account = await multisigs.create({
      threshold: 1,
      signerCommitments: [signer.commitment],
      guardianCommitment: commitment,
      signatureScheme: signer.scheme,
      storageMode: 'private',
      seed,
    }, signer);
    assertSession();
    if (!matchesAccount(account, account.accountId, signer, expectedGrant)) {
      throw new PilotError('The new account does not match the selected wallet and Guardian.');
    }
    await checkInitialState(account.account, config.rpcUrl, assertSession, true);
    let dispatched = false;
    try {
      await guardGuardianRegistration(guardian, async () => {
        await verifyServices(client, guardian, config, signer.scheme, assertSession);
        await checkInitialState(account.account, config.rpcUrl, assertSession, true);
      }, () => account.registerOnGuardian(), () => { dispatched = true; });
      created = account;
    } catch (error) {
      assertSession();
      // A refused prompt or a failed identity check cannot have registered the account.
      // Only a possible concurrent registration or a lost response justifies another signed lookup.
      if (!dispatched || error instanceof PilotError ||
          (error instanceof GuardianHttpError && error.status < 500 && error.status !== 408 && error.status !== 409)) throw error;
      await verifyServices(client, guardian, config, signer.scheme, assertSession);
      ids = await lookup();
      if (!ids.includes(account.accountId)) throw error;
    }
    assertSession();
  }

  const grant = await multisigs.startSession(signer, grantOptions);
  requireGrant(grant.storeId);
  if (restored?.restore === 'target' && listed) {
    const { needsRegistration, registerTarget } = await import('../guardian-switch/recovery.ts');
    if (await authority.readOnly(() => needsRegistration(restored, guardian, assertSession))) {
      await registerTarget(restored, guardian, config, client, signal, assertSession);
      ids = await lookup();
      if (!ids.includes(restored.data.accountId)) throw new PilotError('The selected Guardian has not confirmed this account.');
    }
  }
  const selected = created?.accountId ?? await selectExistingAccount(multisigs, signer, ids,
    { accountId: requested, selectAccount: selection.selectAccount }, signal, commitment);
  assertSession();
  const account = created ?? await multisigs.load(selected, signer);
  assertSession();
  if (!matchesAccount(account, selected, signer, grant.storeId)) {
    if (restored) throw new AccountConflictError('account_state_changed');
    throw new PilotError('This account does not match the selected wallet and Guardian. Reconnect to check available accounts.');
  }
  await checkInitialState(account.account, config.rpcUrl, assertSession);
  assertSession();
  if (restored) {
    const { restoreAccount } = await import('../guardian-switch/recovery.ts');
    await restoreAccount(restored, account.account, client, config, assertSession);
  }
  const remembered: Hint | undefined = signer.publicKey && ids.length <= 1
    ? { publicKey: signer.publicKey, accountId: account.accountId } : undefined;
  if (remembered) reconnect?.remember(remembered);
  return { account, recovered: !created, remembered };
}
