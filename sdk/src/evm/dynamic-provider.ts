import type { DynamicClient } from '@dynamic-labs-sdk/client';
import { getWalletProviderFromWalletAccount } from '@dynamic-labs-sdk/client/core';
import type { EvmWalletAccount } from '@dynamic-labs-sdk/evm';
import { isEvmWalletProvider } from '@dynamic-labs-sdk/evm/core';
import { getTypesForEIP712Domain, serializeTypedData, validateTypedData, type Hex, type TypedDataDefinition } from 'viem';
import { PilotError, WalletRequestError } from '../miden/errors.ts';
import { AccountReadError, failWalletRequest, rpcCode } from './provider.ts';

// Bindings share the selected wallet's lifetime. Each pending request also
// checks its own signal before letting a late reply affect other bindings.
export function bindDynamicProvider(client: DynamicClient, wallet: EvmWalletAccount) {
  const { address } = wallet;
  const lifetime = new AbortController();
  const providerForWallet = () => getWalletProviderFromWalletAccount({ walletAccount: wallet }, client);

  function endSession() {
    lifetime.abort(new DOMException('The selected Dynamic wallet disconnected.', 'AbortError'));
  }
  function checkFailure(error: unknown, mobileMetaMask: boolean, method: 'eth_accounts' | 'eth_signTypedData_v4') {
    const code = rpcCode(error, mobileMetaMask);
    if (code === 4900 || (method === 'eth_accounts' && code === 4100)) {
      endSession();
      lifetime.signal.throwIfAborted();
    }
    return code;
  }
  function observeAddresses(addresses: string[]) {
    if (!addresses.some(connected => connected.toLowerCase() === address.toLowerCase())) endSession();
  }

  function subscribeDisconnect(disconnect: () => void) {
    const events = providerForWallet().events;
    // Each binding owns its callbacks, including when several bindings share an adapter.
    const onAccountsChanged = ({ addresses }: { addresses: string[] }) => observeAddresses(addresses);
    const onDisconnected = () => endSession();
    const signal = lifetime.signal;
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

  async function connectedProvider(signal: AbortSignal) {
    const provider = providerForWallet();
    const walletConnect = provider.walletProviderType === 'walletConnect';
    const mobileMetaMask = provider.walletProviderType === 'qrCode' && provider.metadata.displayName === 'MetaMask';
    let addresses: string[];
    try { addresses = (await provider.getConnectedAddresses()).addresses; }
    catch (error) {
      signal.throwIfAborted();
      checkFailure(error, mobileMetaMask, 'eth_accounts');
      throw new AccountReadError('Dynamic wallet', error);
    }
    signal.throwIfAborted();
    observeAddresses(addresses);
    lifetime.signal.throwIfAborted();
    return { provider, walletConnect, mobileMetaMask };
  }

  async function checkConnection(signal: AbortSignal) {
    await connectedProvider(signal);
  }

  async function prepareSignature(data: TypedDataDefinition, signal: AbortSignal) {
    const { provider, walletConnect, mobileMetaMask } = await connectedProvider(signal);
    if (!isEvmWalletProvider(provider) || !provider.request) {
      throw new PilotError('Use an EVM wallet that supports EIP-712 signing.');
    }
    // Keep viem's typed-data validation and encoding. Use the provider's raw
    // response because viem treats code 5000 as a refusal for every wallet.
    const types = { EIP712Domain: getTypesForEIP712Domain({ domain: data.domain }), ...data.types };
    validateTypedData({ ...data, types });
    const payload = serializeTypedData({ ...data, types });
    const request = provider.request.bind(provider);
    return async () => {
      try { return await request<Hex>({ method: 'eth_signTypedData_v4', params: [address, payload] }); }
      catch (error) {
        signal.throwIfAborted();
        const code = checkFailure(error, mobileMetaMask, 'eth_signTypedData_v4');
        if (walletConnect && code === 5000) throw new WalletRequestError('wallet_request_rejected', code, error);
        failWalletRequest(error, code);
      }
    };
  }

  return { signal: lifetime.signal, subscribeDisconnect, checkConnection, prepareSignature };
}
