import type { DynamicClient } from '@dynamic-labs-sdk/client';
import { getWalletProviderFromWalletAccount } from '@dynamic-labs-sdk/client/core';
import type { EvmWalletAccount, EvmWalletProvider } from '@dynamic-labs-sdk/evm';
import { isEvmWalletProvider } from '@dynamic-labs-sdk/evm/core';
import type { WalletConnectEvmWalletProvider } from '@dynamic-labs-sdk/evm/wallet-connect';
import { numberToHex, type Chain, type Hex } from 'viem';
import { BridgeError, WalletRequestDeclinedError, type FundingCall } from '@gotty/bridge';
import { checkWalletRequest, isUnknownChain, walletErrorCode } from '../wallet-errors.ts';
import { waitForPreparation } from './wallet-preparation.ts';

// Restoring access is a separate user action. It cannot replay a transaction.
export class FundingAccessRequired extends WalletRequestDeclinedError {
  readonly requestAccess: (signal: AbortSignal) => Promise<void>;
  constructor(network: string, requestAccess: (signal: AbortSignal) => Promise<void>) {
    super('Your wallet did not authorize this account on ' + network + '. Review wallet access or reconnect the same account.');
    this.requestAccess = requestAccess;
  }
}

function isWalletConnect(provider: EvmWalletProvider): provider is WalletConnectEvmWalletProvider {
  return provider.walletProviderType === 'walletConnect';
}

export function externalWallet(client: DynamicClient, selected: EvmWalletAccount, chain: Chain,
  checkSelection: (sender: string, signal: AbortSignal) => void) {
  const currentProvider = () => getWalletProviderFromWalletAccount({ walletAccount: selected }, client);
  const provider = currentProvider();
  if (!isEvmWalletProvider(provider) || !provider.request) throw new BridgeError('This wallet cannot send transactions on this network.');
  const request = provider.request.bind(provider);
  // Dynamic routes paired requests through its own active network.
  // A raw EIP-1193 switch alone can leave that selection unchanged.
  const walletConnect = isWalletConnect(provider) ? provider : undefined;
  const mobileMetaMask = provider.walletProviderType === 'qrCode' && provider.metadata.displayName === 'MetaMask';
  const paired = walletConnect ? 'WalletConnect' : mobileMetaMask ? 'MetaMask' : undefined;
  const readNetwork = paired
    ? async () => (await provider.getActiveNetworkId()).networkId
    : () => request<string>({ method: 'eth_chainId', params: [] });
  const chainId = numberToHex(chain.id);
  const reselect = () => new BridgeError('Select the original account on ' + chain.name + '.');
  const reconnect = () => new WalletRequestDeclinedError(
    'Reconnect ' + paired + ' and approve transactions for the selected account on ' + chain.name + '.');

  function check(sender: string, signal: AbortSignal) {
    checkSelection(sender, signal);
    if (currentProvider() !== provider) throw new BridgeError('Reconnect the selected wallet.');
    if (!walletConnect) return;
    // WalletConnect can grant transaction requests without eth_accounts.
    // The session lists each approved account with its exact network.
    const grant = walletConnect.getSession().namespaces.eip155;
    const network = 'eip155:' + chain.id;
    const account = network + ':' + sender.toLowerCase();
    if (!grant?.methods.includes('eth_sendTransaction') || (grant.chains && !grant.chains.includes(network)) ||
        !grant.accounts.some(id => id.toLowerCase() === account)) throw reconnect();
  }

  async function prepareNetwork(sender: string, signal: AbortSignal, checkDeadline?: () => void) {
    const current = await readNetwork();
    check(sender, signal);
    checkDeadline?.();
    if (Number(current) === chain.id) return;
    if (paired) {
      if (!provider.switchActiveNetwork) throw reconnect();
      try { await provider.switchActiveNetwork({ networkId: String(chain.id) }); }
      catch { throw reconnect(); }
      return;
    }
    try { await request({ method: 'wallet_switchEthereumChain', params: [{ chainId }] }); }
    catch (error) {
      if (!isUnknownChain(error)) throw error;
      check(sender, signal);
      checkDeadline?.();
      await request({ method: 'wallet_addEthereumChain', params: [{
        chainId, chainName: chain.name, rpcUrls: chain.rpcUrls.default.http,
        nativeCurrency: chain.nativeCurrency, blockExplorerUrls: chain.blockExplorers && [chain.blockExplorers.default.url],
      }] });
    }
  }

  function readAccounts(signal: AbortSignal) {
    const pending = request<string[]>({ method: 'eth_accounts', params: [] });
    return waitForPreparation(signal, pending).catch((error: unknown) => {
      if (walletErrorCode(error, mobileMetaMask) === 4100) return [];
      throw error;
    });
  }

  // An injected provider can hide every account until the user grants
  // access. Never switch to a different visible account.
  async function hasAccess(sender: string, signal: AbortSignal) {
    check(sender, signal);
    let authorized = true;
    if (!walletConnect) {
      const accounts = await readAccounts(signal);
      check(sender, signal);
      if (!Array.isArray(accounts) || (accounts.length && accounts[0]?.toLowerCase() !== sender.toLowerCase())) {
        throw reselect();
      }
      authorized = accounts.length > 0;
    }
    const network = await waitForPreparation(signal, readNetwork());
    check(sender, signal);
    if (Number(network) !== chain.id) throw reselect();
    return authorized;
  }

  function accessRequired(sender: string) {
    if (paired) return reconnect();
    return new FundingAccessRequired(chain.name, async signal => {
      await hasAccess(sender, signal);
      check(sender, signal);
      const message = 'Wallet access was not updated. Reconnect the original account in your wallet.';
      try { await waitForPreparation(signal, request({ method: 'wallet_requestPermissions', params: [{ eth_accounts: {} }] })); }
      catch { throw new BridgeError(message); }
      if (!await hasAccess(sender, signal)) throw new BridgeError(message);
    });
  }

  return {
    async prepare(sender: string, signal: AbortSignal, checkDeadline?: () => void) {
      check(sender, signal);
      await waitForPreparation(signal, prepareNetwork(sender, signal, checkDeadline));
      if (!await hasAccess(sender, signal)) throw accessRequired(sender);
    },

    async send({ from, to, data, value }: FundingCall, signal: AbortSignal, checkDeadline?: () => void) {
      let authorized: boolean;
      try {
        authorized = await hasAccess(from, signal);
        // The session can end between the last RPC read and this continuation.
        check(from, signal);
      } catch (error) {
        if (error instanceof WalletRequestDeclinedError) throw error;
        throw new WalletRequestDeclinedError('Check the selected wallet and network before retrying.');
      }
      if (!authorized) throw accessRequired(from);
      checkDeadline?.();
      try {
        // A single provider request. Never let a transport retry a wallet prompt.
        return await request<Hex>({ method: 'eth_sendTransaction', params: [{ chainId, from, to, data, value: numberToHex(value) }] });
      } catch (error) {
        const code = walletErrorCode(error, mobileMetaMask);
        if (code === 4001 || (walletConnect && code === 5000)) throw new WalletRequestDeclinedError('Wallet request declined.');
        if (code === 4100) throw accessRequired(from);
        // Even AbortError can mean the reply was lost after the wallet sent the transaction.
        throw new BridgeError(checkWalletRequest, { cause: error });
      }
    },
  };
}
