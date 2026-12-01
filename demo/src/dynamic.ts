import {
  clearDeviceRegistrationRedirectParams, completeDeviceRegistration, createDynamicClient, detectDeviceRegistrationRedirect,
  getDeviceRegistrationTokenFromUrl, refreshAuth, waitForClientInitialized, type DynamicClient,
} from '@dynamic-labs-sdk/client';
import { createWaasWalletAccounts, getChainsMissingWaasWalletAccounts, isWaasWalletAccount } from '@dynamic-labs-sdk/client/waas';
import { addEvmExtension } from '@dynamic-labs-sdk/evm';
import { addEvmWindowInjectedExtension } from '@dynamic-labs-sdk/evm/window-injected';
import { isAddress } from 'viem';
import { requireDynamicUser, verifiedEvmWallets } from '@gotty/miden/dynamic';

export function createPilotDynamic(environmentId: string) {
  const client = createDynamicClient({
    environmentId,
    metadata: { name: 'Gotty', universalLink: window.location.origin },
  });
  addEvmExtension(client);
  addEvmWindowInjectedExtension(client);
  void waitForClientInitialized(client).then(() => {
    const extensions = [import('@dynamic-labs-sdk/evm/metamask').then(({ addMetaMaskEvmExtension }) => addMetaMaskEvmExtension(client))];
    if (client.projectSettings?.sdk.walletConnect?.projectId) {
      extensions.push(import('@dynamic-labs-sdk/evm/wallet-connect').then(({ addWalletConnectEvmExtension }) => addWalletConnectEvmExtension(client)));
    }
    return Promise.all(extensions);
  }).catch(error => console.debug('Dynamic mobile wallets:', error));
  return client;
}

export function embeddedEvmWallets(client: DynamicClient) {
  return verifiedEvmWallets(client)
    .filter(walletAccount => isWaasWalletAccount({ walletAccount }) && isAddress(walletAccount.address));
}

export function externalEvmWallet(client: DynamicClient, credentialId: string, address?: string) {
  return verifiedEvmWallets(client).find(wallet => wallet.verifiedCredentialId === credentialId &&
    (!address || wallet.address.toLowerCase() === address.toLowerCase()) &&
    !isWaasWalletAccount({ walletAccount: wallet }));
}

export async function ensureEmbeddedWallets(client: DynamicClient, userId: string, signal: AbortSignal) {
  const provision = async () => {
    signal.throwIfAborted();
    requireDynamicUser(client, userId);
    // Refresh account credentials before attempting creation, including after a lost response in another tab.
    await refreshAuth(client);
    signal.throwIfAborted();
    requireDynamicUser(client, userId);
    if (getChainsMissingWaasWalletAccounts(client).includes('EVM')) {
      await createWaasWalletAccounts({ chains: ['EVM'] }, client);
    }
    signal.throwIfAborted();
    requireDynamicUser(client, userId);
    const wallets = embeddedEvmWallets(client);
    if (!wallets.length) throw new Error('Dynamic has no embedded EVM wallet for this session.');
    return wallets;
  };
  return navigator.locks
    ? navigator.locks.request(`gotty-dynamic-wallet:${userId}`, { signal }, provision)
    : provision();
}

export async function completeDeviceRedirect(client: DynamicClient): Promise<boolean> {
  const url = window.location.href;
  if (!detectDeviceRegistrationRedirect({ url })) return false;
  const deviceToken = getDeviceRegistrationTokenFromUrl({ url });
  try {
    if (!deviceToken) throw new Error('The device verification link is invalid.');
    await completeDeviceRegistration({ deviceToken }, client);
    return true;
  } finally {
    clearDeviceRegistrationRedirectParams();
  }
}
