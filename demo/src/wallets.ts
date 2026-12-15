import { refreshUser, type DynamicClient } from '@dynamic-labs-sdk/client';
import { createWaasWalletAccounts, getChainsMissingWaasWalletAccounts, isWaasWalletAccount } from '@dynamic-labs-sdk/client/waas';
import { isAddress } from 'viem';
import { PilotError } from '@gotty/miden';
import { requireDynamicUser, verifiedEvmWallets } from '@gotty/miden/dynamic';

export function embeddedEvmWallets(client: DynamicClient) {
  return verifiedEvmWallets(client)
    .filter(walletAccount => isWaasWalletAccount({ walletAccount }) && isAddress(walletAccount.address));
}

export function externalEvmWallet(client: DynamicClient, credentialId: string, address?: string) {
  return verifiedEvmWallets(client).find(wallet => wallet.verifiedCredentialId === credentialId &&
    (!address || wallet.address.toLowerCase() === address.toLowerCase()) &&
    !isWaasWalletAccount({ walletAccount: wallet }));
}

export async function ensureEmbeddedWallets(
  client: DynamicClient, userId: string, signal: AbortSignal,
  onStage: (stage: 'dynamicProfile' | 'dynamicLookup' | 'dynamicCreate') => void,
) {
  const provision = async () => {
    signal.throwIfAborted();
    onStage('dynamicProfile');
    requireDynamicUser(client, userId);
    // Another tab may already have created the wallet. Read fresh credentials
    // inside the lock without rotating the signed-in user's session.
    const profile = await refreshUser(client);
    signal.throwIfAborted();
    requireDynamicUser(client, userId);
    if (profile?.id !== userId) throw new PilotError('Dynamic could not confirm this account. Sign in again with the same account.');
    onStage('dynamicLookup');
    if (getChainsMissingWaasWalletAccounts(client).includes('EVM')) {
      onStage('dynamicCreate');
      await createWaasWalletAccounts({ chains: ['EVM'] }, client);
      signal.throwIfAborted();
      requireDynamicUser(client, userId);
      onStage('dynamicLookup');
    }
    return embeddedEvmWallets(client);
  };
  return navigator.locks
    ? navigator.locks.request(`gotty-dynamic-wallet:${userId}`, { signal }, provision)
    : provision();
}
