import {
  clearDeviceRegistrationRedirectParams, completeDeviceRegistration, createDynamicClient, detectDeviceRegistrationRedirect,
  getDeviceRegistrationTokenFromUrl, waitForClientInitialized, type DynamicClient,
} from '@dynamic-labs-sdk/client';
import { addEvmExtension } from '@dynamic-labs-sdk/evm';
import { addEvmWindowInjectedExtension } from '@dynamic-labs-sdk/evm/window-injected';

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
