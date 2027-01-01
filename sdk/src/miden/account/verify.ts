import type { MidenClient } from '@miden-sdk/miden-sdk';
import { SESSION_REQUEST_VERSION, type GuardianHttpClient, type SignatureScheme, type StatusResponse } from '@openzeppelin/guardian-client';
import { EcdsaFormat, tryComputeEcdsaCommitmentHex } from '@openzeppelin/miden-multisig-client';
import { accountId } from '../address.ts';
import { GuardianCompatibilityError, GuardianUnavailableError, PilotError, RpcUnavailableError } from '../errors.ts';
import { guardianEnvironment, midenMainnet, type MidenNetworkName, type NetworkProfile } from '../network.ts';
import { withNativeHandles } from '../native-handles.ts';

export function checkGuardianStatus(status: Pick<StatusResponse, 'status' | 'environment' | 'version' | 'sessions'>, network: MidenNetworkName = 'testnet') {
  if (status.status !== 'ok') {
    throw new GuardianUnavailableError();
  }
  if (status.environment !== guardianEnvironment(network)) {
    throw new GuardianCompatibilityError('environment', network === 'mainnet'
      ? 'This Guardian does not serve the selected Mainnet deployment.' : 'The configured Guardian must use Miden Testnet.');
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

export async function verifyGuardian(guardian: GuardianHttpClient, config: NetworkProfile, scheme: SignatureScheme, check: () => void) {
  check();
  const unavailable = (cause: unknown): never => { check(); throw new GuardianUnavailableError(cause); };
  const status = await guardian.getStatus().catch(unavailable);
  check();
  checkGuardianStatus(status, config.network);
  const { commitment, pubkey } = await guardian.getPubkey(scheme).catch(unavailable);
  check();
  if (commitment !== config.guardianCommitment ||
      (scheme === 'ecdsa' && (typeof pubkey !== 'string' || !EcdsaFormat.isValidPublicKeyPoint(pubkey) ||
        tryComputeEcdsaCommitmentHex(pubkey) !== commitment))) {
    throw new PilotError('The Guardian signing key differs from the key selected for this network.');
  }
}

/** Only live reads are retryable. The protocol and fee issuer are local, synced values. */
export async function syncPublicChain(client: MidenClient) {
  return client.syncChain().catch(cause => { throw new RpcUnavailableError(cause); });
}

export function isNetworkUnavailable(error: unknown) {
  return error instanceof GuardianUnavailableError || error instanceof RpcUnavailableError;
}

/** Status skips RPC negotiation. Require the negotiated block zero and the synced protocol configuration too. */
export async function verifyRpc(client: MidenClient, config: NetworkProfile, check: () => void, opening = false) {
  check();
  const unavailable = (cause: unknown): never => { check(); throw new RpcUnavailableError(cause); };
  const status = await client.checkHealth().catch(unavailable);
  check();
  if (!status.reachable) throw new RpcUnavailableError();
  if (status.genesisCommitment !== config.genesisCommitment) throw new PilotError('The RPC reports a different Miden genesis.');
  if (opening) {
    const header = await client.chain.getBlockHeader(0).catch(unavailable);
    const matches = withNativeHandles(own => own(header).blockNum() === 0 && own(header.commitment()).toHex() === config.genesisCommitment);
    check();
    if (!matches) throw new PilotError('Block zero does not match the selected Miden deployment.');
  }
  const protocol = await client.protocolConfig();
  const issuer = withNativeHandles(own => own(own(protocol).feeFaucetId()).toString());
  check();
  const feeId = await client.feeFaucetId();
  const fee = withNativeHandles(own => own(feeId).toString());
  check();
  if (fee !== issuer || fee !== accountId(config.tokenId, config.network) ||
      (config.network === 'mainnet' && fee !== accountId(midenMainnet.tokenId, 'mainnet'))) {
    throw new PilotError('The configured token differs from the selected network fee asset.');
  }
  return fee;
}

export async function verifyServices(client: MidenClient, guardian: GuardianHttpClient, config: NetworkProfile,
  scheme: SignatureScheme, check: () => void, opening = false) {
  // A failed Guardian request must not dispose the store while a native sync or read is in flight.
  const [service, chain] = await Promise.allSettled([
    verifyGuardian(guardian, config, scheme, check),
    (async () => {
      if (opening) (await syncPublicChain(client)).free?.();
      return verifyRpc(client, config, check, opening);
    })(),
  ]);
  check();
  // A concurrent outage must never turn a known identity mismatch into a retryable result.
  if (chain.status === 'rejected' && !isNetworkUnavailable(chain.reason)) throw chain.reason;
  if (service.status === 'rejected') throw service.reason;
  if (chain.status === 'rejected') throw chain.reason;
  return chain.value;
}
