import {
  authenticatePasskeyMFA, authenticateTotpMfaDevice, checkStepUpAuth, getWalletAccounts,
  isDeviceRegistrationRequired, isUserMissingMfaAuth, sendEmailOTP, TokenScope, UserRejectedError, verifyOTP, type DynamicClient,
} from '@dynamic-labs-sdk/client';
import { isWaasWalletAccount } from '@dynamic-labs-sdk/client/waas';
import { isEvmWalletAccount, type EvmWalletAccount } from '@dynamic-labs-sdk/evm';
import { createWalletClientForWalletAccount } from '@dynamic-labs-sdk/evm/viem';
import { isAddress, type TypedDataDefinition } from 'viem';
import { fromTypedDataSigner } from './evm.ts';
import { bindDynamicProvider } from './evm/dynamic-provider.ts';
import { verifyEmbeddedSignature, type StepUpChallenge } from './evm/dynamic-step-up.ts';
import { failWalletPreparation, type PromptCheck, reportsPrompt } from './evm/prompt.ts';
import { PilotError, WalletRequestError } from './miden/errors.ts';
import { notify } from './notifications.ts';

export type { StepUpChallenge } from './evm/dynamic-step-up.ts';

function walletFailure(error: unknown, signal: AbortSignal) {
  signal.throwIfAborted();
  return error instanceof UserRejectedError ? new WalletRequestError('wallet_request_rejected', error.code, error) : error;
}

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
  const { client } = options;
  const wallet = { ...options.wallet };
  const onStepUp = options.onStepUp?.bind(options), onSignature = options.onSignature?.bind(options);
  const userId = client.user?.id;
  const login = client.user?.sessionId;
  if (!userId) throw new PilotError('Sign in to Dynamic before connecting to Miden.');
  const { id, verifiedCredentialId, walletProviderKey } = wallet;
  if (!isAddress(wallet.address)) throw new Error('Invalid EVM address.');
  const address = wallet.address;
  const external = isWaasWalletAccount({ walletAccount: wallet }) ? undefined : bindDynamicProvider(client, wallet);
  function assertActive() {
    external?.assertActive();
    if (requireDynamicUser(client, userId).sessionId !== login) {
      throw new DOMException('Your Dynamic session changed.', 'AbortError');
    }
    if (external && isUserMissingMfaAuth(client)) {
      throw new PilotError('Complete Dynamic multi-factor authentication before connecting to Miden.');
    }
    const selected = verifiedEvmWallets(client).some(current => current.verifiedCredentialId === verifiedCredentialId &&
      current.address.toLowerCase() === address.toLowerCase() && current.id === id && current.walletProviderKey === walletProviderKey);
    if (!selected) throw new DOMException('The connected wallet changed.', 'AbortError');
  }

  assertActive();
  let embeddedClient: Awaited<ReturnType<typeof createWalletClientForWalletAccount>> | undefined;
  async function prepareSignature(data: TypedDataDefinition, signal: AbortSignal, check: () => void) {
    if (external) return external.prepareSignature(data, signal);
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
    return { sign: () => signer.signTypedData(data), checkGrant: undefined };
  }
  async function signTypedData(data: TypedDataDefinition, signal: AbortSignal, beforePrompt?: PromptCheck) {
    const check = () => { signal.throwIfAborted(); assertActive(); };
    check();
    function preparationFailed(error: unknown) {
      const failure = walletFailure(error, signal);
      if (!beforePrompt) throw failure;
      return failWalletPreparation(failure);
    }
    const { sign, checkGrant } = await prepareSignature(data, signal, check).catch(preparationFailed);
    // A checkpoint can reject a different request. Preserve its own error.
    if (beforePrompt) {
      await beforePrompt();
      if (checkGrant) {
        check();
        await checkGrant().catch(preparationFailed);
      }
    }
    check();
    beforePrompt?.onPrompt?.();
    const signature = await sign().catch((error: unknown) => { throw walletFailure(error, signal); });
    if (external) {
      check();
      await external.checkConnection(signal);
    }
    check();
    if (onSignature) notify(onSignature);
    return signature;
  }
  const selectedWallet = fromTypedDataSigner({
    address, assertActive, subscribeDisconnect: external?.subscribeDisconnect, signTypedData,
  });
  if ('signTypedData' in selectedWallet) reportsPrompt.add(selectedWallet.signTypedData);
  if (external) Object.assign(selectedWallet, { checkConnection: external.checkConnection });
  return selectedWallet;
}
