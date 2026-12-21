import {
  authenticatePasskeyMFA, authenticateTotpMfaDevice, checkStepUpAuth, getConnectedAddresses, getWalletAccounts,
  isDeviceRegistrationRequired, isUserMissingMfaAuth, sendEmailOTP, TokenScope, UserRejectedError, verifyOTP, type DynamicClient,
} from '@dynamic-labs-sdk/client';
import { getWalletProviderFromWalletAccount } from '@dynamic-labs-sdk/client/core';
import { isWaasWalletAccount } from '@dynamic-labs-sdk/client/waas';
import { isEvmWalletAccount, type EvmWalletAccount } from '@dynamic-labs-sdk/evm';
import { isEvmWalletProvider } from '@dynamic-labs-sdk/evm/core';
import { createWalletClientForWalletAccount } from '@dynamic-labs-sdk/evm/viem';
import { BaseError, createWalletClient, custom, isAddress, type TypedDataDefinition } from 'viem';
import { fromTypedDataSigner } from './evm.ts';
import { PilotError, WalletRequestError } from './miden/errors.ts';

export type StepUpChallenge = {
  method: 'email' | 'totp' | 'passkey';
  send?: () => Promise<void>;
  verify: (code: string) => Promise<void>;
};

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
  const { client, wallet, onStepUp, onSignature } = options;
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

  async function verifyEmbeddedSignature(signal: AbortSignal, check: () => void) {
    const scope = TokenScope.Walletsign;
    const { isRequired, credentials, defaultCredentialId } = await checkStepUpAuth({ scope }, client);
    check();
    if (isRequired) {
      if (!onStepUp) throw new PilotError('This Dynamic wallet requires an onStepUp handler for signature verification.');
      const supported = credentials.filter(credential => ['email', 'passkey', 'totp'].includes(credential.format));
      const credential = supported.find(entry => entry.id === defaultCredentialId) ?? supported[0];
      const requestedScopes = [scope];
      if (credential?.format === 'passkey') {
        await onStepUp({ method: 'passkey', verify: async () => {
          check();
          await authenticatePasskeyMFA({ requestedScopes }, client);
        } }, signal);
      } else if (credential?.format === 'totp') {
        await onStepUp({ method: 'totp', verify: async code => {
          check();
          await authenticateTotpMfaDevice({ code, requestedScopes }, client);
        } }, signal);
      } else if (credential?.format === 'email') {
        const email = requireDynamicUser(client, userId).email;
        if (!email) throw new Error('Dynamic requires a verified email address to authorize the signature.');
        let verification: Awaited<ReturnType<typeof sendEmailOTP>> | undefined;
        await onStepUp({
          method: 'email',
          send: async () => { check(); verification = await sendEmailOTP({ email, purpose: scope }, client); },
          verify: async code => {
            check();
            if (!verification) throw new Error('Request a code to continue.');
            await verifyOTP({ otpVerification: verification, verificationToken: code, requestedScopes }, client);
          },
        }, signal);
      } else {
        throw new Error('Dynamic has no supported verification method for this signature.');
      }
    }
  }

  assertActive();
  let embeddedClient: Awaited<ReturnType<typeof createWalletClientForWalletAccount>> | undefined;
  function disconnectExternalWallet() {
    externalLifetime.abort(new DOMException('The selected Dynamic wallet disconnected.', 'AbortError'));
  }
  function checkExternalFailure(error: unknown, readingAccounts: boolean) {
    const lostAccess = (cause: unknown) => typeof cause === 'object' && cause !== null && 'code' in cause &&
      (cause.code === 4900 || (readingAccounts && cause.code === 4100));
    if (error instanceof BaseError ? error.walk(lostAccess) : lostAccess(error)) {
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
        throw new PilotError('Could not read the accounts connected to your Dynamic wallet. Try again.', { cause: error });
      });
    signal.throwIfAborted();
    observeExternalAddresses(addresses);
    externalLifetime.signal.throwIfAborted();
  }
  async function signTypedData(data: TypedDataDefinition, signal: AbortSignal, beforePrompt?: () => Promise<void>) {
    const check = () => { signal.throwIfAborted(); assertActive(); };
    check();
    let signature;
    if (embedded) {
      await verifyEmbeddedSignature(signal, check);
      check();
      embeddedClient ??= await createWalletClientForWalletAccount({ walletAccount: wallet }, client);
      if (beforePrompt) await beforePrompt();
      check();
      signature = await embeddedClient.signTypedData(data);
    } else {
      await checkExternalAddress(signal);
      const provider = getWalletProviderFromWalletAccount({ walletAccount: wallet }, client);
      if (!isEvmWalletProvider(provider) || !provider.request) {
        throw new PilotError('Use an EVM wallet that supports EIP-712 signing.');
      }
      // Guardian signs Miden requests off-chain, independent of the wallet's active EVM network.
      const walletClient = createWalletClient({
        account: address,
        transport: custom({ request: provider.request.bind(provider) }),
      });
      if (beforePrompt) await beforePrompt();
      check();
      signature = await walletClient.signTypedData(data);
      check();
      await checkExternalAddress(signal);
    }
    check();
    onSignature?.();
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
  if (!embedded) Object.assign(selectedWallet, { checkConnection: checkExternalAddress });
  return selectedWallet;
}
