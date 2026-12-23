import type { MidenClient } from '@miden-sdk/miden-sdk';
import { GuardianHttpError, SESSION_REQUEST_VERSION, type Signer, type StatusResponse } from '@openzeppelin/guardian-client';
import { AccountInspector, type Multisig, type MultisigClient } from '@openzeppelin/miden-multisig-client';
import { accountId } from '../address.ts';
import type { createAccountAuthority } from '../guardian/authority.ts';
import { withNativeHandles } from '../native-handles.ts';
import { AccountSelectionRequiredError, GuardianCompatibilityError, GuardianUnavailableError, PilotError } from '../errors.ts';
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
    supportsSigner(account, signer) && storeId === account.guardianCommitment.toLowerCase() + ':' + signer.commitment.toLowerCase();
}

async function selectExistingAccount(
  client: MultisigClient, signer: Signer, ids: string[], selection: AccountSelection, signal: AbortSignal,
): Promise<string> {
  let candidates = ids;
  if (ids.length > 1 && selection.accountId === undefined) {
    // Lookup returns only IDs. Inspect each policy before offering a choice, and import only the chosen account.
    const compatible = await Promise.all(ids.map(async id => {
      const state = await client.guardianClient.getState(id);
      try {
        const policy = AccountInspector.fromBase64(state.stateJson.data);
        return Boolean(policy.guardianCommitment && policy.guardianScheme) && policy.numSigners === 1 && supportsSigner(policy, signer);
      } catch {
        return false; // An unsupported account layout cannot authorize this session.
      }
    }));
    candidates = ids.filter((_, index) => compatible[index]);
  }
  return chooseAccount(candidates, selection, signal);
}

export function checkGuardianStatus(status: Pick<StatusResponse, 'status' | 'environment' | 'version' | 'sessions'>) {
  if (status.status !== 'ok') {
    throw new GuardianUnavailableError();
  }
  if (status.environment !== 'testnet') {
    throw new GuardianCompatibilityError('environment', 'The configured Guardian must use Miden Testnet.');
  }
  const version = typeof status.version === 'string' ? status.version : 'unknown';
  // Gotty executes locally, so it does not depend on the execution attempt reported since Guardian 0.22.
  if (!/^0\.(?:20|21|22)\.(?:0|[1-9]\d*)$/.test(version)) {
    throw new GuardianCompatibilityError('version',
      `This wallet requires a stable Guardian 0.20.x, 0.21.x or 0.22.x release. The endpoint reports ${version}.`);
  }
  if (status.sessions?.requestAuthVersion !== SESSION_REQUEST_VERSION) {
    throw new GuardianCompatibilityError('sessions', `The Guardian endpoint must support v${SESSION_REQUEST_VERSION} sessions.`);
  }
}

/** Resolve exactly one Guardian account for this EVM identity before exposing the wallet. */
export async function openAccount(
  client: MidenClient, multisigs: MultisigClient, authority: ReturnType<typeof createAccountAuthority>,
  tokenId: string, selection: AccountSelection, progress: Progress, reconnect?: Reconnection,
) {
  const { signer, signal, assertActive: assertSession } = authority;
  const grantOptions = { ttlSeconds: 3600, onEnded: authority.onGrantEnded, store: reconnect?.store };
  const guardian = multisigs.guardianClient;
  notify(() => progress('guardian'));
  assertSession();
  // A failed Guardian request must not dispose the client while a native sync still uses its store.
  const [service, sync] = await Promise.allSettled([guardian.getStatus(), client.syncChain()]);
  if (sync.status === 'fulfilled') sync.value.free?.();
  assertSession();
  if (service.status === 'rejected') throw new GuardianUnavailableError(service.reason);
  checkGuardianStatus(service.value);
  if (sync.status === 'rejected') throw sync.reason;
  const feeId = await client.feeFaucetId();
  const feeToken = withNativeHandles(own => own(feeId).toString());
  assertSession();
  if (feeToken !== accountId(tokenId)) {
    throw new PilotError('The configured token differs from the testnet fee asset.');
  }
  guardian.setSigner(signer);
  const requested = selection.accountId?.toLowerCase();
  const known = reconnect?.hint;
  if (known && (requested === undefined || requested === known.accountId)) {
    notify(() => progress('recovery'));
    assertSession();
    const resumed = reconnect.store && await multisigs.resumeSession(signer, reconnect.store, { onEnded: authority.onGrantEnded });
    assertSession();
    const grant = resumed || await multisigs.startSession(signer, grantOptions);
    assertSession();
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
    return { account, recovered: true, remembered: known };
  }
  const lookup = async () => {
    const { accounts } = await guardian.lookupAccountByKeyCommitment(signer.commitment);
    assertSession();
    const ids = [...new Set(accounts.map(match => match.accountId.toLowerCase()))];
    // A later reload without an explicit ID must offer the chooser again.
    if (ids.length > 1) reconnect?.forget('multiple');
    return ids;
  };
  let ids = await lookup();
  assertSession();

  let created: Multisig | undefined;
  if (requested !== undefined && !ids.includes(requested)) {
    throw new PilotError('The selected Miden account is unavailable for this wallet.');
  }
  if (ids.length) {
    notify(() => progress('recovery'));
    assertSession();
  } else {
    const { commitment } = await guardian.getPubkey(signer.scheme);
    // The seed builds a reproducible account ID. Authorization still requires the private signer.
    const identity = new TextEncoder().encode(`gotty:testnet:v1:${signer.commitment}:${commitment}`);
    const seed = new Uint8Array(await crypto.subtle.digest('SHA-256', identity));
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
    try {
      await account.registerOnGuardian();
      created = account;
    } catch (error) {
      assertSession();
      ids = await lookup();
      if (!ids.includes(account.accountId)) throw error;
    }
    assertSession();
  }

  const grant = await multisigs.startSession(signer, grantOptions);
  assertSession();
  const selected = created?.accountId ?? await selectExistingAccount(multisigs, signer, ids, selection, signal);
  assertSession();
  const account = created ?? await multisigs.load(selected, signer);
  assertSession();
  if (!matchesAccount(account, selected, signer, grant.storeId)) {
    throw new PilotError('This account does not match the selected wallet and Guardian. Reconnect to check available accounts.');
  }
  const remembered: Hint | undefined = signer.publicKey && ids.length <= 1
    ? { publicKey: signer.publicKey, accountId: account.accountId } : undefined;
  if (remembered) reconnect?.remember(remembered);
  return { account, recovered: !created, remembered };
}
