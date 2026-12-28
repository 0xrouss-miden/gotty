import type { DynamicClient } from '@dynamic-labs-sdk/client';
import { getWalletProviderFromWalletAccount } from '@dynamic-labs-sdk/client/core';
import type { EvmWalletAccount } from '@dynamic-labs-sdk/evm';
import { isEvmWalletProvider } from '@dynamic-labs-sdk/evm/core';
import { numberToHex, type Chain, type Hex } from 'viem';
import { BridgeError, WalletRequestDeclinedError, type FundingCall } from '@gotty/bridge';

// Restoring access is a separate user action. It cannot replay a transaction.
export class FundingAccessRequired extends WalletRequestDeclinedError {
  readonly requestAccess: (signal: AbortSignal) => Promise<void>;
  constructor(network: string, requestAccess: (signal: AbortSignal) => Promise<void>) {
    super('Your wallet did not authorize this account on ' + network + '. Review wallet access or reconnect the same account.');
    this.requestAccess = requestAccess;
  }
}

function rpcCode(error: unknown) {
  return error && typeof error === 'object' && 'code' in error ? error.code : undefined;
}

export function externalWallet(client: DynamicClient, selected: EvmWalletAccount, chain: Chain,
  check: (sender: string, signal: AbortSignal) => void) {
  const provider = getWalletProviderFromWalletAccount({ walletAccount: selected }, client);
  if (!isEvmWalletProvider(provider) || !provider.request) throw new BridgeError('This wallet cannot send transactions on this network.');
  const request = provider.request.bind(provider);
  const chainId = numberToHex(chain.id);

  // The provider may hide every account until the user grants access.
  // Never treat a different visible account as permission to switch signers.
  async function hasAccess(sender: string, signal: AbortSignal) {
    check(sender, signal);
    const accounts = await request<string[]>({ method: 'eth_accounts', params: [] }).catch((error: unknown) => {
      if (rpcCode(error) === 4100) return [];
      throw error;
    });
    check(sender, signal);
    const network = await request<string>({ method: 'eth_chainId', params: [] });
    check(sender, signal);
    if (!Array.isArray(accounts) || Number(network) !== chain.id ||
        (accounts.length && accounts[0]?.toLowerCase() !== sender.toLowerCase())) {
      throw new BridgeError('Select the original account on ' + chain.name + '.');
    }
    return accounts.length > 0;
  }

  function accessRequired(sender: string) {
    return new FundingAccessRequired(chain.name, async signal => {
      await hasAccess(sender, signal);
      check(sender, signal);
      const message = 'Wallet access was not updated. Reconnect the original account in your wallet.';
      try { await request({ method: 'wallet_requestPermissions', params: [{ eth_accounts: {} }] }); }
      catch { throw new BridgeError(message); }
      if (!await hasAccess(sender, signal)) throw new BridgeError(message);
    });
  }

  return {
    async prepare(sender: string, signal: AbortSignal) {
      const current = await request<string>({ method: 'eth_chainId', params: [] });
      check(sender, signal);
      if (Number(current) !== chain.id) {
        try { await request({ method: 'wallet_switchEthereumChain', params: [{ chainId }] }); }
        catch (error) {
          if (rpcCode(error) !== 4902) throw error;
          check(sender, signal);
          await request({ method: 'wallet_addEthereumChain', params: [{
            chainId, chainName: chain.name, rpcUrls: chain.rpcUrls.default.http,
            nativeCurrency: chain.nativeCurrency, blockExplorerUrls: chain.blockExplorers && [chain.blockExplorers.default.url],
          }] });
        }
      }
      if (!await hasAccess(sender, signal)) throw accessRequired(sender);
    },

    async send({ from, to, data, value }: FundingCall, signal: AbortSignal, checkDeadline?: () => void) {
      let authorized: boolean;
      try {
        authorized = await hasAccess(from, signal);
        // The session can end between the last RPC read and this continuation.
        check(from, signal);
      } catch { throw new WalletRequestDeclinedError('Check the selected wallet and network before retrying.'); }
      if (!authorized) throw accessRequired(from);
      checkDeadline?.();
      try {
        // A single provider request. Never let a transport retry a wallet prompt.
        return await request<Hex>({ method: 'eth_sendTransaction', params: [{ chainId, from, to, data, value: numberToHex(value) }] });
      } catch (error) {
        if (rpcCode(error) === 4001) throw new WalletRequestDeclinedError('Wallet request declined.');
        if (rpcCode(error) === 4100) throw accessRequired(from);
        throw error;
      }
    },
  };
}
