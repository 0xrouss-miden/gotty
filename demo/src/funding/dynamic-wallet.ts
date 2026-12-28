import {
  authenticatePasskeyMFA, authenticateTotpMfaDevice, checkStepUpAuth, sendEmailOTP, TokenScope, verifyOTP, type DynamicClient,
} from '@dynamic-labs-sdk/client';
import { isWaasWalletAccount } from '@dynamic-labs-sdk/client/waas';
import type { EvmWalletAccount } from '@dynamic-labs-sdk/evm';
import { createWalletClientForWalletAccount } from '@dynamic-labs-sdk/evm/viem';
import { createWalletClient, http, isAddressEqual, keccak256, type Hex } from 'viem';
import { getBalance } from 'viem/actions';
import { arcTestnet, WalletRequestDeclinedError, BridgeError, type FundingCall, type FundingRoute, type FundingSubmission } from '@gotty/bridge';
import { verifiedEvmWallets, type StepUpChallenge } from '@gotty/miden/dynamic';
import { requireWalletAccess } from '../sign-in.ts';
import { externalWallet } from './external-wallet.ts';
import { waitForPreparation } from './wallet-preparation.ts';

export type FundingWallet = {
  client: DynamicClient;
  selected: EvmWalletAccount;
  verify: (challenge: StepUpChallenge, signal: AbortSignal) => Promise<void>;
};

async function verifyEmbedded({ client, verify }: FundingWallet, signal: AbortSignal, check: () => void) {
  const scope = TokenScope.Walletsign;
  const requestedScopes = [scope];
  const auth = await checkStepUpAuth({ scope }, client);
  check();
  if (!auth.isRequired) return;
  const options = auth.credentials.filter(c => ['passkey', 'email', 'totp'].includes(c.format));
  const method = (options.find(c => c.id === auth.defaultCredentialId) ?? options[0])?.format;
  if (method !== 'email' && method !== 'passkey' && method !== 'totp') throw new BridgeError('No supported signing verification method.');
  let otpVerification: Awaited<ReturnType<typeof sendEmailOTP>> | undefined;
  let verified = false;
  let latest = 0;
  const lifetime = new AbortController();
  const active = AbortSignal.any([signal, lifetime.signal]);
  function assertOpen() { active.throwIfAborted(); check(); }
  await verify({
    method,
    ...(method === 'email' && { async send() {
      assertOpen();
      const request = ++latest;
      otpVerification = undefined;
      verified = false;
      const email = client.user?.email;
      if (!email) throw new BridgeError('A verified email is required for this wallet.');
      const result = await sendEmailOTP({ email, purpose: scope }, client);
      assertOpen();
      if (request === latest) otpVerification = result;
    } }),
    async verify(code) {
      assertOpen();
      const request = latest;
      if (method === 'passkey') await authenticatePasskeyMFA({ requestedScopes }, client);
      else if (method === 'totp') await authenticateTotpMfaDevice({ code, requestedScopes }, client);
      else if (otpVerification) await verifyOTP({ otpVerification, verificationToken: code, requestedScopes }, client);
      else throw new BridgeError('Request a code first.');
      assertOpen();
      if (request !== latest) throw new BridgeError('Use the latest code.');
      verified = true;
    },
  }, active).finally(() => lifetime.abort());
  check();
  if (!verified) throw new BridgeError('Complete wallet verification first.');
}

async function prepareEmbedded(binding: FundingWallet, call: FundingCall, route: FundingRoute, amount: bigint) {
  const { from, to, data, value } = call;
  const { chain } = route;
  const evm = createWalletClient({ chain, transport: http(undefined, { retryCount: 0 }) });
  const { account } = await createWalletClientForWalletAccount({ walletAccount: binding.selected }, binding.client);
  if (account.type !== 'local' || !isAddressEqual(account.address, from)) throw new BridgeError('Reconnect the selected embedded wallet.');
  const { nonce, gas, maxFeePerGas, maxPriorityFeePerGas } =
    await evm.prepareTransactionRequest({ account, data, to, value, type: 'eip1559' });
  const fee = gas * maxFeePerGas;
  // Gas uses 18 decimals and the ERC-20 uses six. Both draw on the same Arc balance.
  const spend = chain.id === arcTestnet.id ? amount * 10n ** 12n : value;
  if (await getBalance(evm, { address: from }) < fee + spend) {
    throw new BridgeError('Leave more ' + chain.nativeCurrency.symbol + ' for gas on ' + chain.name + '.');
  }
  return {
    fee, evm,
    sign: () => account.signTransaction({ type: 'eip1559', chainId: chain.id, nonce, gas,
      maxFeePerGas, maxPriorityFeePerGas, to, data, value }),
  };
}

export function fundingWallet(binding: FundingWallet, route: FundingRoute, amount: bigint, confirmGas: (fee: bigint) => Promise<void>):
  Pick<FundingSubmission, 'prepareWallet' | 'send'> {
  const { client, selected } = binding;
  const { chain } = route;
  let preparedCall: FundingCall | undefined;
  const userId = client.user?.id, sessionId = client.user?.sessionId;
  const { id, verifiedCredentialId, walletProviderKey, address } = selected;
  const embedded = isWaasWalletAccount({ walletAccount: selected });
  let external: ReturnType<typeof externalWallet> | undefined;
  let prepared: Awaited<ReturnType<typeof prepareEmbedded>> | undefined;

  function check(sender: string, signal: AbortSignal) {
    signal.throwIfAborted();
    if (!userId || client.user?.sessionId !== sessionId || address.toLowerCase() !== sender.toLowerCase() ||
        !verifiedEvmWallets(client).some(w => w.id === id && w.verifiedCredentialId === verifiedCredentialId &&
          w.walletProviderKey === walletProviderKey && w.address.toLowerCase() === sender.toLowerCase())) {
      throw new BridgeError('Reconnect the selected wallet.');
    }
    requireWalletAccess(client, userId);
  }

  return {
    async prepareWallet(sender, signal, call) {
      check(sender, signal);
      if (call.chainId !== chain.id || !isAddressEqual(call.from, sender)) throw new BridgeError('The selected network or sender changed.');
      preparedCall = undefined;
      const reviewed = { ...call };
      if (embedded) {
        prepared = await waitForPreparation(signal, prepareEmbedded(binding, reviewed, route, amount));
        check(sender, signal);
        await confirmGas(prepared.fee);
        check(sender, signal);
        await waitForPreparation(signal, verifyEmbedded(binding, signal, () => check(sender, signal)));
      } else {
        external = externalWallet(client, selected, chain, check);
        await external.prepare(sender, signal);
      }
      check(sender, signal);
      preparedCall = reviewed;
    },
    async send(call, signal, beforeBroadcast, checkDeadline) {
      const { from, to, data, value, chainId: network } = call;
      if (!preparedCall || network !== chain.id || from !== preparedCall.from || to !== preparedCall.to ||
          data !== preparedCall.data || value !== preparedCall.value) throw new WalletRequestDeclinedError('The reviewed call changed.');
      preparedCall = undefined;
      if (external) return external.send(call, signal, checkDeadline);
      if (!embedded || !prepared) throw new WalletRequestDeclinedError('This wallet cannot send transactions on this network.');
      let signed: Hex;
      try {
        check(from, signal);
        signed = await waitForPreparation(signal, prepared.sign());
        check(from, signal);
      } catch {
        throw new WalletRequestDeclinedError('Could not sign the transaction. Check your embedded wallet and gas balance.');
      }
      await beforeBroadcast(keccak256(signed));
      check(from, signal);
      checkDeadline?.();
      return prepared.evm.sendRawTransaction({ serializedTransaction: signed });
    },
  };
}
