import { createSessionStore } from '#session-store';
import { MidenClient } from '@miden-sdk/miden-sdk';
import { GuardianHttpClient } from '@openzeppelin/guardian-client';
import { secureGuardian } from '../guardian/client-compat.ts';
import { deployment, type NetworkProfile } from '../network.ts';
import type { ProvingMode } from '../proving/policy.ts';
import { verifyServices } from './verify.ts';

export type SessionStore = Awaited<ReturnType<typeof createSessionStore>>;

export async function releaseStore(client: MidenClient | undefined, store: SessionStore | undefined): Promise<void> {
  const failures: unknown[] = [];
  try { await client?.[Symbol.asyncDispose](); } catch (error) { failures.push(error); }
  try { await store?.remove(); } catch (error) { failures.push(error); }
  if (failures.length === 1) throw failures[0];
  if (failures.length) throw new AggregateError(failures, 'Closing the Miden client and removing its store both failed.');
}

export function createClient(config: NetworkProfile, store: SessionStore, mode: ProvingMode) {
  return MidenClient.create({
    rpcUrl: config.rpcUrl,
    proverUrl: mode === 'local' ? 'local' : config.proverUrl,
    feeFaucetId: config.tokenId,
    noteTransportUrl: config.noteTransportUrl ?? deployment(config.network).noteTransportUrl,
    storeName: store.name,
    exclusive: true,
    useWorker: false,
    autoSync: false,
  });
}

/** A read-only probe has no signer, delegate, account, persistent store or note subscription. */
export async function withPublicClient<T>(config: NetworkProfile, signal: AbortSignal,
  action: (client: MidenClient, active: AbortSignal) => Promise<T>) {
  const life = new AbortController();
  const active = AbortSignal.any([signal, life.signal]);
  const check = () => active.throwIfAborted();
  check();
  const store = await createSessionStore(() => life.abort());
  let client: MidenClient | undefined;
  try {
    check();
    client = await createClient(config, store, 'local');
    check();
    return await action(client, active);
  } finally {
    life.abort();
    await releaseStore(client, store);
  }
}

export function verifyPublicNetwork(config: NetworkProfile, signal: AbortSignal) {
  return withPublicClient(config, signal, async (client, active) => {
    const guardian = secureGuardian(new GuardianHttpClient(config.guardianUrl), active);
    const tokenId = await verifyServices(client, guardian, config, 'ecdsa', () => active.throwIfAborted(), true);
    return Object.freeze({ network: config.network, genesisCommitment: config.genesisCommitment,
      guardianCommitment: config.guardianCommitment, tokenId, tokenDecimals: config.tokenDecimals });
  });
}
