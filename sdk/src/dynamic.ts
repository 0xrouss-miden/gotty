import {
  authenticatePasskeyMFA, authenticateTotpMfaDevice, checkStepUpAuth, getConnectedAddresses, getWalletAccounts,
  isDeviceRegistrationRequired, isUserMissingMfaAuth, sendEmailOTP, TokenScope, UserRejectedError, verifyOTP, type DynamicClient,
} from '@dynamic-labs-sdk/client';
import { getWalletProviderFromWalletAccount } from '@dynamic-labs-sdk/client/core';
import { isWaasWalletAccount } from '@dynamic-labs-sdk/client/waas';
import { isEvmWalletAccount, type EvmWalletAccount } from '@dynamic-labs-sdk/evm';
import { isEvmWalletProvider } from '@dynamic-labs-sdk/evm/core';
import { createWalletClientForWalletAccount } from '@dynamic-labs-sdk/evm/viem';
import { getTypesForEIP712Domain, isAddress, serializeTypedData, validateTypedData, type Hex, type TypedDataDefinition } from 'viem';
import { fromTypedDataSigner } from './evm.ts';
import { verifyEmbeddedSignature, type StepUpChallenge } from './evm/dynamic-step-up.ts';
import { failWalletPreparation, type PromptCheck, reportsPrompt } from './evm/preflight.ts';
import { AccountReadError, rpcCode } from './evm/provider.ts';
import { PilotError, WalletRequestError } from './miden/errors.ts';
import { notify } from './notifications.ts';

export type { StepUpChallenge } from './evm/dynamic-step-up.ts';

export function verifiedEvmWallets(client: DynamicClient) {
  const credentialIds = new Set(client.user?.verifiedCredentials.map(credential => credential.id));
  return getWalletAccounts(client)
    .filter(isEvmWalletAccount)
    .filter(wallet => wallet.verifiedCredentialId && credentialIds.has(wallet.verifiedCredentialId));
}

export function requireDynamicUser(client: DynamicClient, userId: string | undefined) {
  const user = client.user;
  if (!user || user.id !== userId || !client.token || (client.sessionExpiresAt?.getTime() ?? Infinity) <= Date.now()) {
    throw new DOMException('Your Dynamic session ended.', 'AbortError');
  }
  if (isDeviceRegistrationRequired(user)) throw new Error('Verify this device using the link in your Dynamic email.');
  return user;
}

export function fromDynamicWallet(options: {
  client: DynamicClient;
  wallet: EvmWalletAccount;
  onStepUp?: (challenge: StepUpChallenge, signal: AbortSignal) => Promise<void>;
  onSignature?: () => void;
}) {
  const { client, wallet } = options;
  const onStepUp = options.onStepUp?.bind(options), onSignature = options.onSignature?.bind(options);
  const userId = client.user?.id;
  const login = client.user?.sessionId;
  if (!userId) throw new PilotError('Sign in to Dynamic before connecting to Miden.');
  const embedded = isWaasWalletAccount({ walletAccount: wallet });
  const { id, verifiedCredentialId, walletProviderKey } = wallet;
  if (!isAddress(wallet.address)) throw new Error('Invalid EVM address.');
  const address = wallet.address;
  const externalLifetime = new AbortController();
  function assertActive() {
    externalLifetime.signal.throwIfAborted();
    if (requireDynamicUser(client, userId).sessionId !== login) {
      throw new DOMException('Your Dynamic session changed.', 'AbortError');
    }
    if (!embedded && isUserMissingMfaAuth(client)) {
      throw new PilotError('Complete Dynamic multi-factor authentication before connecting to Miden.');
    }
    const selected = verifiedEvmWallets(client).some(current => current.verifiedCredentialId === verifiedCredentialId &&
      current.address.toLowerCase() === address.toLowerCase() && current.id === id && current.walletProviderKey === walletProviderKey);
    if (!selected) throw new DOMException('The connected wallet changed.', 'AbortError');
  }

  assertActive();
  let embeddedClient: Awaited<ReturnType<typeof createWalletClientForWalletAccount>> | undefined;
  function disconnectExternalWallet() {
    externalLifetime.abort(new DOMException('The selected Dynamic wallet disconnected.', 'AbortError'));
  }
  function checkExternalFailure(error: unknown, readingAccounts: boolean) {
    const code = rpcCode(error);
    if (code === 4900 || (readingAccounts && code === 4100)) {
      disconnectExternalWallet();
      externalLifetime.signal.throwIfAborted();
    }
  }
  function observeExternalAddresses(addresses: string[]) {
    if (!addresses.some(connected => connected.toLowerCase() === address.toLowerCase())) disconnectExternalWallet();
  }
  function subscribeExternalDisconnect(disconnect: () => void) {
    const events = getWalletProviderFromWalletAccount({ walletAccount: wallet }, client).events;
    // Each binding owns its callbacks, including when several bindings share an adapter.
    const onAccountsChanged = ({ addresses }: { addresses: string[] }) => observeExternalAddresses(addresses);
    const onDisconnected = () => disconnectExternalWallet();
    const signal = externalLifetime.signal;
    if (signal.aborted) disconnect();
    else {
      signal.addEventListener('abort', disconnect, { once: true });
      events?.on('accountsChanged', onAccountsChanged);
      events?.on('disconnected', onDisconnected);
    }
    return () => {
      signal.removeEventListener('abort', disconnect);
      events?.off('accountsChanged', onAccountsChanged);
      events?.off('disconnected', onDisconnected);
    };
  }
  async function checkExternalAddress(signal: AbortSignal) {
    const { addresses } = await getConnectedAddresses({ walletProviderKey }, client)
      .catch((error: unknown) => {
        signal.throwIfAborted();
        checkExternalFailure(error, true);
        throw new AccountReadError('Dynamic wallet', error);
      });
    signal.throwIfAborted();
    observeExternalAddresses(addresses);
    externalLifetime.signal.throwIfAborted();
  }
  async function prepareSignature(data: TypedDataDefinition, signal: AbortSignal, check: () => void) {
    if (embedded) {
      const scope = TokenScope.Walletsign, requestedScopes = [scope];
      await verifyEmbeddedSignature(await checkStepUpAuth({ scope }, client), {
        signal, check, onStepUp,
        passkey: () => authenticatePasskeyMFA({ requestedScopes }, client),
        totp: code => authenticateTotpMfaDevice({ code, requestedScopes }, client),
        async sendEmail() {
          const email = requireDynamicUser(client, userId).email;
          if (!email) throw new PilotError('Dynamic requires a verified email address to authorize the signature.');
          const otpVerification = await sendEmailOTP({ email, purpose: scope }, client);
          return verificationToken => verifyOTP({ otpVerification, verificationToken, requestedScopes }, client);
        },
      });
      check();
      embeddedClient ??= await createWalletClientForWalletAccount({ walletAccount: wallet }, client);
      const signer = embeddedClient;
      return () => signer.signTypedData(data);
    }
    await checkExternalAddress(signal);
    const provider = getWalletProviderFromWalletAccount({ walletAccount: wallet }, client);
    if (!isEvmWalletProvider(provider) || !provider.request) {
      throw new PilotError('Use an EVM wallet that supports EIP-712 signing.');
    }
    // Keep viem's typed-data validation and encoding. Use the provider's raw
    // response because viem treats code 5000 as a refusal for every wallet.
    const types = { EIP712Domain: getTypesForEIP712Domain({ domain: data.domain }), ...data.types };
    validateTypedData({ ...data, types });
    const payload = serializeTypedData({ ...data, types });
    const request = provider.request.bind(provider);
    const walletConnect = provider.walletProviderType === 'walletConnect';
    const mobileMetaMask = provider.walletProviderType === 'qrCode' && provider.metadata.displayName === 'MetaMask';
    return async () => {
      try { return await request<Hex>({ method: 'eth_signTypedData_v4', params: [address, payload] }); }
      catch (error) {
        const code = rpcCode(error);
        if (walletConnect && code === 5000) throw new WalletRequestError('wallet_request_rejected', code, error);
        // MetaMask Connect wraps the wallet's response in RPCInvokeMethodErr.
        if (mobileMetaMask && code === 53 && error && typeof error === 'object' && 'rpcCode' in error && error.rpcCode === 4001) {
          throw new WalletRequestError('wallet_request_rejected', 4001, error);
        }
        throw error;
      }
    };
  }
  async function signTypedData(data: TypedDataDefinition, signal: AbortSignal, beforePrompt?: PromptCheck) {
    const check = () => { signal.throwIfAborted(); assertActive(); };
    check();
    const sign = await prepareSignature(data, signal, check).catch((error: unknown) => {
      if (!beforePrompt || error instanceof UserRejectedError) throw error;
      return failWalletPreparation(error);
    });
    if (beforePrompt) await beforePrompt();
    check();
    beforePrompt?.onPrompt?.();
    const signature = await sign();
    if (!embedded) {
      check();
      await checkExternalAddress(signal);
    }
    check();
    if (onSignature) notify(onSignature);
    return signature;
  }
  const selectedWallet = fromTypedDataSigner({
    address, assertActive, subscribeDisconnect: embedded ? undefined : subscribeExternalDisconnect,
    async signTypedData(data, signal, beforePrompt) {
      try { return await signTypedData(data, signal, beforePrompt); }
      catch (error) {
        signal.throwIfAborted();
        if (!embedded) checkExternalFailure(error, false);
        if (error instanceof UserRejectedError) throw new WalletRequestError('wallet_request_rejected', error.code, error);
        throw error;
      }
    },
  });
  if ('signTypedData' in selectedWallet) reportsPrompt.add(selectedWallet.signTypedData);
  if (!embedded) Object.assign(selectedWallet, { checkConnection: checkExternalAddress });
  return selectedWallet;
}
