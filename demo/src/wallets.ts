import { refreshUser, type DynamicClient } from '@dynamic-labs-sdk/client';
import { createWaasWalletAccounts, getChainsMissingWaasWalletAccounts, isWaasWalletAccount } from '@dynamic-labs-sdk/client/waas';
import { isAddress } from 'viem';
import { PilotError } from '@gotty/miden';
import { verifiedEvmWallets } from '@gotty/miden/dynamic';
import { requireSignIn, requireWalletAccess } from './sign-in.ts';

export function embeddedEvmWallets(client: DynamicClient) {
  return verifiedEvmWallets(client)
    .filter(walletAccount => isWaasWalletAccount({ walletAccount }) && isAddress(walletAccount.address));
}

export function externalEvmWallet(client: DynamicClient, credentialId: string, address?: string) {
  return verifiedEvmWallets(client).find(wallet => wallet.verifiedCredentialId === credentialId &&
    (!address || wallet.address.toLowerCase() === address.toLowerCase()) &&
    !isWaasWalletAccount({ walletAccount: wallet }));
}

export async function refreshWalletProfile(client: DynamicClient, userId: string, signal: AbortSignal) {
  signal.throwIfAborted();
  requireSignIn(client, userId);
  const profile = await refreshUser(client);
  signal.throwIfAborted();
  requireWalletAccess(client, userId);
  if (profile?.id !== userId) throw new PilotError('Dynamic could not confirm this account. Sign in again with the same account.');
}

export async function ensureEmbeddedWallets(
  client: DynamicClient, userId: string, signal: AbortSignal,
  onStage: (stage: 'dynamicProfile' | 'dynamicLookup' | 'dynamicCreate') => void,
) {
  const provision = async () => {
    signal.throwIfAborted();
    onStage('dynamicProfile');
    // Another tab may already have created the wallet. Read fresh credentials
    // inside the lock without rotating the signed-in user's session.
    await refreshWalletProfile(client, userId, signal);
    signal.throwIfAborted();
    requireWalletAccess(client, userId);
    onStage('dynamicLookup');
    if (getChainsMissingWaasWalletAccounts(client).includes('EVM')) {
      onStage('dynamicCreate');
      await createWaasWalletAccounts({ chains: ['EVM'] }, client);
      signal.throwIfAborted();
      requireWalletAccess(client, userId);
      onStage('dynamicLookup');
    }
    return embeddedEvmWallets(client);
  };
  return navigator.locks
    ? navigator.locks.request(`gotty-dynamic-wallet:${userId}`, { signal }, provision)
    : provision();
}
