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
import { arcTestnet, ArcRequestDeclined, BridgeError, type ArcCall, type ArcSubmission } from '@gotty/bridge';
import { verifiedEvmWallets, type StepUpChallenge } from '@gotty/miden/dynamic';
import { requireWalletAccess } from '../sign-in.ts';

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

const chainId = numberToHex(arcTestnet.id);

async function prepareEmbedded(binding: FundingWallet, call: ArcCall, amount: bigint) {
  const { from, to, data } = call;
  const arc = createWalletClient({ chain: arcTestnet, transport: http(undefined, { retryCount: 0 }) });
  const { account } = await createWalletClientForWalletAccount({ walletAccount: binding.selected }, binding.client);
  if (account.type !== 'local' || !isAddressEqual(account.address, from)) throw new BridgeError('Reconnect the selected embedded wallet.');
  const { nonce, gas, maxFeePerGas, maxPriorityFeePerGas } =
    await arc.prepareTransactionRequest({ account, data, to, value: 0n, type: 'eip1559' });
  const fee = gas * maxFeePerGas;
  // Gas uses 18 decimals and the ERC-20 uses six. Both draw on the same Arc balance.
  if (await getBalance(arc, { address: from }) < fee + amount * 10n ** 12n) {
    throw new BridgeError('Leave more USDC in the wallet for Arc gas.');
  }
  return {
    fee, arc,
    sign: () => account.signTransaction({ type: 'eip1559', chainId: arcTestnet.id, nonce, gas,
      maxFeePerGas, maxPriorityFeePerGas, to, data, value: 0n }),
  };
}

export function arcWallet(binding: FundingWallet, amount: bigint, confirmGas: (fee: bigint) => Promise<void>):
  Pick<ArcSubmission, 'prepareWallet' | 'send'> {
  const { client, selected } = binding;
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
    if (!request) throw new BridgeError('This wallet cannot send Arc transactions.');
    const accounts = await request<string[]>({ method: 'eth_accounts', params: [] });
    const network = await request<string>({ method: 'eth_chainId', params: [] });
    check(sender, signal);
    if (accounts[0]?.toLowerCase() !== sender.toLowerCase() || Number(network) !== arcTestnet.id) {
      throw new BridgeError('Select the original account on Arc Testnet.');
    }
  }

  return {
    async prepareWallet(sender, signal, call) {
      check(sender, signal);
      if (embedded) {
        prepared = await prepareEmbedded(binding, call, amount);
        check(sender, signal);
        await confirmGas(prepared.fee);
        check(sender, signal);
        return verifyEmbedded(binding, signal, () => check(sender, signal));
      }
      if (!request) throw new BridgeError('This wallet cannot send Arc transactions.');
      const current = await request<string>({ method: 'eth_chainId', params: [] });
      check(sender, signal);
      if (Number(current) !== arcTestnet.id) {
        try { await request({ method: 'wallet_switchEthereumChain', params: [{ chainId }] }); }
        catch (error) {
          if (!error || typeof error !== 'object' || !('code' in error) || error.code !== 4902) throw error;
          check(sender, signal);
          await request({ method: 'wallet_addEthereumChain', params: [{
            chainId, chainName: arcTestnet.name, rpcUrls: arcTestnet.rpcUrls.default.http,
            nativeCurrency: arcTestnet.nativeCurrency, blockExplorerUrls: [arcTestnet.blockExplorers.default.url],
          }] });
        }
      }
      await checkExternal(sender, signal);
    },
    async send({ from, to, data }, signal, beforeBroadcast) {
      if (!embedded && request) {
        try { await checkExternal(from, signal); }
        catch { throw new ArcRequestDeclined('Check the selected wallet and Arc network before retrying.'); }
        try {
          // A single provider request. Never let a transport retry a wallet prompt.
          return await request<Hex>({ method: 'eth_sendTransaction', params: [{ chainId, from, to, data, value: '0x0' }] });
        } catch (error) {
          if (error && typeof error === 'object' && 'code' in error && error.code === 4001) {
            throw new ArcRequestDeclined('Wallet request declined.');
          }
          throw error;
        }
      }
      if (!embedded || !prepared) throw new ArcRequestDeclined('This wallet cannot send Arc transactions.');
      let signed: Hex;
      try {
        check(from, signal);
        signed = await prepared.sign();
        check(from, signal);
      } catch {
        throw new ArcRequestDeclined('Could not sign the Arc transaction. Check your embedded wallet and gas balance.');
      }
      await beforeBroadcast(keccak256(signed));
      check(from, signal);
      return prepared.arc.sendRawTransaction({ serializedTransaction: signed });
    },
  };
}
