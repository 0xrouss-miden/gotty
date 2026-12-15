import { refreshAuth, type DynamicClient } from '@dynamic-labs-sdk/client';
import { createWaasWalletAccounts, getChainsMissingWaasWalletAccounts, isWaasWalletAccount } from '@dynamic-labs-sdk/client/waas';
import { isAddress } from 'viem';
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
  onStage: (stage: 'dynamicRefresh' | 'dynamicLookup' | 'dynamicCreate') => void,
) {
  const provision = async () => {
    signal.throwIfAborted();
    onStage('dynamicRefresh');
    requireDynamicUser(client, userId);
    // Refresh account credentials before attempting creation, including after a lost response in another tab.
    await refreshAuth(client);
    signal.throwIfAborted();
    requireDynamicUser(client, userId);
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
