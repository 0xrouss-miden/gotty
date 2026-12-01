import {
  authenticatePasskeyMFA, authenticateTotpMfaDevice, checkStepUpAuth, clearDeviceRegistrationRedirectParams,
  completeDeviceRegistration, createDynamicClient, detectDeviceRegistrationRedirect, getDeviceRegistrationTokenFromUrl,
  getConnectedAddresses, getWalletAccounts, isDeviceRegistrationRequired, isUserMissingMfaAuth,
  refreshAuth, sendEmailOTP, TokenScope, verifyOTP, waitForClientInitialized,
  type DynamicClient,
} from '@dynamic-labs-sdk/client';
import { getWalletProviderFromWalletAccount } from '@dynamic-labs-sdk/client/core';
import { createWaasWalletAccounts, getChainsMissingWaasWalletAccounts, isWaasWalletAccount } from '@dynamic-labs-sdk/client/waas';
import { addEvmExtension, isEvmWalletAccount, type EvmWalletAccount } from '@dynamic-labs-sdk/evm';
import { isEvmWalletProvider } from '@dynamic-labs-sdk/evm/core';
import { createWalletClientForWalletAccount } from '@dynamic-labs-sdk/evm/viem';
import { addEvmWindowInjectedExtension } from '@dynamic-labs-sdk/evm/window-injected';
import { createWalletClient, custom, isAddress } from 'viem';
import { PilotError } from '../miden/errors.ts';

export type StepUpChallenge = {
  method: 'email' | 'totp' | 'passkey';
  send?: () => Promise<void>;
  verify: (code: string) => Promise<void>;
};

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

function verifiedEvmWallets(client: DynamicClient) {
  const credentialIds = new Set(client.user?.verifiedCredentials.map(credential => credential.id));
  return getWalletAccounts(client)
    .filter(isEvmWalletAccount)
    .filter(wallet => wallet.verifiedCredentialId && credentialIds.has(wallet.verifiedCredentialId));
}

export function embeddedEvmWallet(client: DynamicClient) {
  return verifiedEvmWallets(client)
    .filter(walletAccount => isWaasWalletAccount({ walletAccount }))
    .sort((a, b) => a.address.toLowerCase().localeCompare(b.address.toLowerCase()))[0];
}

export function externalEvmWallet(client: DynamicClient, credentialId: string) {
  return verifiedEvmWallets(client).find(wallet => wallet.verifiedCredentialId === credentialId &&
    !isWaasWalletAccount({ walletAccount: wallet }));
}

function activeUser(client: DynamicClient, userId: string) {
  const user = client.user;
  if (user?.id !== userId || !client.token || (client.sessionExpiresAt?.getTime() ?? Infinity) <= Date.now()) {
    throw new DOMException('Your Dynamic session ended.', 'AbortError');
  }
  if (isDeviceRegistrationRequired(user)) throw new Error('Verify this device using the link in your Dynamic email.');
  return user;
}

export async function ensureEmbeddedWallet(client: DynamicClient, userId: string, signal: AbortSignal) {
  const provision = async () => {
    signal.throwIfAborted();
    activeUser(client, userId);
    // Refresh account credentials before attempting creation, including after a lost response in another tab.
    await refreshAuth(client);
    signal.throwIfAborted();
    activeUser(client, userId);
    if (getChainsMissingWaasWalletAccounts(client).includes('EVM')) {
      await createWaasWalletAccounts({ chains: ['EVM'] }, client);
    }
    signal.throwIfAborted();
    activeUser(client, userId);
    const wallet = embeddedEvmWallet(client);
    if (!wallet || !isAddress(wallet.address)) throw new Error('Dynamic has no embedded EVM wallet for this session.');
    return wallet;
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

export async function openDynamicSigner(options: {
  client: DynamicClient;
  userId: string;
  wallet: EvmWalletAccount;
  signal: AbortSignal;
  onStepUp: (challenge: StepUpChallenge) => Promise<void>;
  onSignature: () => void;
}) {
  const { client, userId, wallet, signal, onStepUp, onSignature } = options;
  const address = wallet.address;
  const embedded = isWaasWalletAccount({ walletAccount: wallet });
  const credentialId = wallet.verifiedCredentialId;
  if (!isAddress(address)) throw new Error('Invalid EVM address.');
  function assertActive() {
    signal.throwIfAborted();
    activeUser(client, userId);
    if (!embedded && isUserMissingMfaAuth(client)) {
      throw new PilotError('Complete Dynamic multi-factor authentication before connecting to Miden.');
    }
    const selected = embedded ? embeddedEvmWallet(client) : credentialId && externalEvmWallet(client, credentialId);
    if (!selected || selected.id !== wallet.id) throw new DOMException('The connected wallet changed.', 'AbortError');
  }

  async function verifyEmbeddedSignature() {
    const scope = TokenScope.Walletsign;
    const { isRequired, credentials, defaultCredentialId } = await checkStepUpAuth({ scope }, client);
    assertActive();
    if (isRequired) {
      const supported = credentials.filter(credential => ['email', 'passkey', 'totp'].includes(credential.format));
      const credential = supported.find(entry => entry.id === defaultCredentialId) ?? supported[0];
      const requestedScopes = [scope];
      if (credential?.format === 'passkey') {
        await onStepUp({ method: 'passkey', verify: async () => {
          assertActive();
          await authenticatePasskeyMFA({ requestedScopes }, client);
        } });
      } else if (credential?.format === 'totp') {
        await onStepUp({ method: 'totp', verify: async code => {
          assertActive();
          await authenticateTotpMfaDevice({ code, requestedScopes }, client);
        } });
      } else if (credential?.format === 'email') {
        const email = activeUser(client, userId).email;
        if (!email) throw new Error('Dynamic requires a verified email address to authorize the signature.');
        let verification: Awaited<ReturnType<typeof sendEmailOTP>> | undefined;
        await onStepUp({
          method: 'email',
          send: async () => { assertActive(); verification = await sendEmailOTP({ email, purpose: scope }, client); },
          verify: async code => {
            assertActive();
            if (!verification) throw new Error('Request a code to continue.');
            await verifyOTP({ otpVerification: verification, verificationToken: code, requestedScopes }, client);
          },
        });
      } else {
        throw new Error('Dynamic has no supported verification method for this signature.');
      }
    }
  }

  assertActive();
  const { connectGuardianSigner } = await import('./signer.ts');
  let embeddedClient: Awaited<ReturnType<typeof createWalletClientForWalletAccount>> | undefined;
  const signer = await connectGuardianSigner(address, async data => {
    assertActive();
    let signature;
    if (embedded) {
      await verifyEmbeddedSignature();
      assertActive();
      embeddedClient ??= await createWalletClientForWalletAccount({ walletAccount: wallet }, client);
      assertActive();
      signature = await embeddedClient.signTypedData(data);
    } else {
      const { addresses } = await getConnectedAddresses({ walletProviderKey: wallet.walletProviderKey }, client)
        .catch(() => { throw new PilotError('Reconnect your wallet by signing out and signing in again.'); });
      if (!addresses.some(connected => connected.toLowerCase() === address.toLowerCase())) {
        throw new PilotError('Select the account you signed in with in your wallet and try again.');
      }
      const provider = getWalletProviderFromWalletAccount({ walletAccount: wallet }, client);
      if (!isEvmWalletProvider(provider) || !provider.request) {
        throw new PilotError('Use an EVM wallet that supports EIP-712 signing.');
      }
      // Guardian signs Miden requests off-chain, independent of the wallet's active EVM network.
      const walletClient = createWalletClient({
        account: address,
        transport: custom({ request: provider.request.bind(provider) }),
      });
      assertActive();
      signature = await walletClient.signTypedData(data);
    }
    assertActive();
    onSignature();
    return signature;
  }, assertActive);
  return { signer, assertActive };
}
