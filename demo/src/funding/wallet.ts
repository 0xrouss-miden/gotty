import {
  authenticatePasskeyMFA, authenticateTotpMfaDevice, checkStepUpAuth, sendEmailOTP, TokenScope, verifyOTP, type DynamicClient,
} from '@dynamic-labs-sdk/client';
import { getWalletProviderFromWalletAccount } from '@dynamic-labs-sdk/client/core';
import { isWaasWalletAccount } from '@dynamic-labs-sdk/client/waas';
import type { EvmWalletAccount } from '@dynamic-labs-sdk/evm';
import { isEvmWalletProvider } from '@dynamic-labs-sdk/evm/core';
import { createWalletClientForWalletAccount } from '@dynamic-labs-sdk/evm/viem';
import { createWalletClient, http, isAddressEqual, keccak256, numberToHex, type Hex } from 'viem';
import { getBalance } from 'viem/actions';
import { arcTestnet, WalletRequestDeclinedError, BridgeError, type FundingCall, type FundingRoute, type FundingSubmission } from '@gotty/bridge';
import { verifiedEvmWallets, type StepUpChallenge } from '@gotty/miden/dynamic';
import { requireWalletAccess } from '../sign-in.ts';

export type FundingWallet = {
  client: DynamicClient;
  selected: EvmWalletAccount;
  verify: (challenge: StepUpChallenge, signal: AbortSignal) => Promise<void>;
};

// A wallet can report the right account and chain, but still lack permission
// for this account on a newly added network. Reauthorization is a separate
// user action. It must never replay the transaction that failed.
export class FundingAccessRequired extends WalletRequestDeclinedError {
  readonly requestAccess: (signal: AbortSignal) => Promise<void>;
  constructor(network: string, requestAccess: (signal: AbortSignal) => Promise<void>) {
    super('Your wallet did not authorize this account on ' + network + '. Review wallet access or reconnect the same account.');
    this.requestAccess = requestAccess;
  }
}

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
  const chainId = numberToHex(chain.id);
  let preparedCall: FundingCall | undefined;
  const user = client.user;
  const embedded = isWaasWalletAccount({ walletAccount: selected });
  const provider = getWalletProviderFromWalletAccount({ walletAccount: selected }, client);
  const request = isEvmWalletProvider(provider) && provider.request?.bind(provider);
  let prepared: Awaited<ReturnType<typeof prepareEmbedded>> | undefined;

  function check(sender: string, signal: AbortSignal) {
    signal.throwIfAborted();
    if (!user || client.user?.sessionId !== user.sessionId || !verifiedEvmWallets(client).some(w =>
      w.id === selected.id && w.verifiedCredentialId === selected.verifiedCredentialId &&
      w.walletProviderKey === selected.walletProviderKey && w.address.toLowerCase() === sender.toLowerCase())) {
      throw new BridgeError('Reconnect the selected wallet.');
    }
    requireWalletAccess(client, user.id);
  }

  async function checkExternal(sender: string, signal: AbortSignal) {
    if (!request) throw new BridgeError('This wallet cannot send transactions on this network.');
    const accounts = await request<string[]>({ method: 'eth_accounts', params: [] });
    const network = await request<string>({ method: 'eth_chainId', params: [] });
    check(sender, signal);
    if (accounts[0]?.toLowerCase() !== sender.toLowerCase() || Number(network) !== chain.id) {
      throw new BridgeError('Select the original account on ' + chain.name + '.');
    }
  }

  return {
    async prepareWallet(sender, signal, call) {
      check(sender, signal);
      if (call.chainId !== chain.id || !isAddressEqual(call.from, sender)) throw new BridgeError('The selected network or sender changed.');
      preparedCall = { ...call };
      if (embedded) {
        prepared = await prepareEmbedded(binding, call, route, amount);
        check(sender, signal);
        await confirmGas(prepared.fee);
        check(sender, signal);
        return verifyEmbedded(binding, signal, () => check(sender, signal));
      }
      if (!request) throw new BridgeError('This wallet cannot send transactions on this network.');
      const current = await request<string>({ method: 'eth_chainId', params: [] });
      check(sender, signal);
      if (Number(current) !== chain.id) {
        try { await request({ method: 'wallet_switchEthereumChain', params: [{ chainId }] }); }
        catch (error) {
          if (!error || typeof error !== 'object' || !('code' in error) || error.code !== 4902) throw error;
          check(sender, signal);
          await request({ method: 'wallet_addEthereumChain', params: [{
            chainId, chainName: chain.name, rpcUrls: chain.rpcUrls.default.http,
            nativeCurrency: chain.nativeCurrency, blockExplorerUrls: chain.blockExplorers && [chain.blockExplorers.default.url],
          }] });
        }
      }
      await checkExternal(sender, signal);
    },
    async send({ from, to, data, value, chainId: network }, signal, beforeBroadcast) {
      if (!preparedCall || network !== chain.id || from !== preparedCall.from || to !== preparedCall.to ||
          data !== preparedCall.data || value !== preparedCall.value) throw new WalletRequestDeclinedError('The reviewed call changed.');
      preparedCall = undefined;
      if (!embedded && request) {
        try { await checkExternal(from, signal); }
        catch { throw new WalletRequestDeclinedError('Check the selected wallet and network before retrying.'); }
        try {
          // A single provider request. Never let a transport retry a wallet prompt.
          return await request<Hex>({ method: 'eth_sendTransaction', params: [{ chainId, from, to, data, value: numberToHex(value) }] });
        } catch (error) {
          if (error && typeof error === 'object' && 'code' in error) {
            if (error.code === 4001) throw new WalletRequestDeclinedError('Wallet request declined.');
            if (error.code === 4100) {
              throw new FundingAccessRequired(chain.name, async active => {
                await checkExternal(from, active);
                try {
                  await request({ method: 'wallet_requestPermissions', params: [{ eth_accounts: {} }] });
                } catch {
                  throw new BridgeError('Wallet access was not updated. Reconnect the original account in your wallet.');
                }
                await checkExternal(from, active);
              });
            }
          }
          throw error;
        }
      }
      if (!embedded || !prepared) throw new WalletRequestDeclinedError('This wallet cannot send transactions on this network.');
      let signed: Hex;
      try {
        check(from, signal);
        signed = await prepared.sign();
        check(from, signal);
      } catch {
        throw new WalletRequestDeclinedError('Could not sign the transaction. Check your embedded wallet and gas balance.');
      }
      await beforeBroadcast(keccak256(signed));
      check(from, signal);
      return prepared.evm.sendRawTransaction({ serializedTransaction: signed });
    },
  };
}
