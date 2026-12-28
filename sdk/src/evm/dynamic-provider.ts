import { onEvent, type DynamicClient } from '@dynamic-labs-sdk/client';
import { getWalletProviderFromWalletAccount, getWalletProviderRegistry } from '@dynamic-labs-sdk/client/core';
import type { EvmWalletAccount, EvmWalletProvider } from '@dynamic-labs-sdk/evm';
import { isEvmWalletProvider } from '@dynamic-labs-sdk/evm/core';
import type { WalletConnectEvmWalletProvider } from '@dynamic-labs-sdk/evm/wallet-connect';
import { getTypesForEIP712Domain, serializeTypedData, validateTypedData, type Hex, type TypedDataDefinition } from 'viem';
import { PilotError, WalletRequestError } from '../miden/errors.ts';
import { AccountReadError, rpcCode, walletRequestError } from './provider.ts';

function isWalletConnect(provider: EvmWalletProvider): provider is WalletConnectEvmWalletProvider {
  return provider.walletProviderType === 'walletConnect';
}

// Dynamic lists accounts across networks but routes a request on the active one.
async function checkSigningGrant(provider: WalletConnectEvmWalletProvider, address: string) {
  let allowed: boolean;
  try {
    const { networkId } = await provider.getActiveNetworkId();
    const grant = provider.getSession().namespaces.eip155;
    const network = 'eip155:' + networkId;
    const account = network + ':' + address.toLowerCase();
    allowed = grant?.methods.includes('eth_signTypedData_v4') && (!grant.chains || grant.chains.includes(network)) &&
      grant.accounts.some(id => id.toLowerCase() === account);
  } catch (error) {
    throw new AccountReadError('Dynamic wallet', error);
  }
  if (!allowed) throw new PilotError('Reconnect WalletConnect and approve typed-data signing for this account on the active network.');
}

// Bindings share the selected wallet's lifetime. Each pending request also
// checks its own signal before letting a late reply affect other bindings.
export function bindDynamicProvider(client: DynamicClient, wallet: EvmWalletAccount) {
  const { address, walletProviderKey } = wallet;
  const lifetime = new AbortController();
  const provider = getWalletProviderFromWalletAccount({ walletAccount: wallet }, client);

  function endSession() {
    lifetime.abort(new DOMException('The selected Dynamic wallet disconnected.', 'AbortError'));
  }
  // A higher-priority provider can replace the original under the same key
  // without changing the address or the user's verified credential.
  function checkRegistration() {
    if (getWalletProviderRegistry(client).getByKey(walletProviderKey) !== provider) endSession();
  }
  function assertActive() {
    checkRegistration();
    lifetime.signal.throwIfAborted();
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
    const { events } = provider;
    // Each binding owns its callbacks, including when several bindings share an adapter.
    const onAccountsChanged = ({ addresses }: { addresses: string[] }) => observeAddresses(addresses);
    const onDisconnected = () => endSession();
    const onProviderChanged = (event: { walletProviderKey: string }) => {
      if (event.walletProviderKey === walletProviderKey) checkRegistration();
    };
    const signal = lifetime.signal;
    assertActive();
    signal.addEventListener('abort', disconnect, { once: true });
    const stopChanges = onEvent({ event: 'walletProviderChanged', listener: onProviderChanged }, client);
    const stopRemovals = onEvent({ event: 'walletProviderUnregistered', listener: onProviderChanged }, client);
    events?.on('accountsChanged', onAccountsChanged);
    events?.on('disconnected', onDisconnected);
    return () => {
      stopChanges();
      stopRemovals();
      signal.removeEventListener('abort', disconnect);
      events?.off('accountsChanged', onAccountsChanged);
      events?.off('disconnected', onDisconnected);
    };
  }

  function isMobileMetaMask() {
    return provider.walletProviderType === 'qrCode' && provider.metadata.displayName === 'MetaMask';
  }

  async function checkConnection(signal: AbortSignal) {
    assertActive();
    const mobileMetaMask = isMobileMetaMask();
    let addresses: string[];
    try { addresses = (await provider.getConnectedAddresses()).addresses; }
    catch (error) {
      signal.throwIfAborted();
      checkFailure(error, mobileMetaMask, 'eth_accounts');
      throw new AccountReadError('Dynamic wallet', error);
    }
    signal.throwIfAborted();
    observeAddresses(addresses);
    assertActive();
  }

  async function prepareSignature(data: TypedDataDefinition, signal: AbortSignal) {
    await checkConnection(signal);
    if (!isEvmWalletProvider(provider) || !provider.request) {
      throw new PilotError('Use an EVM wallet that supports EIP-712 signing.');
    }
    const walletConnect = isWalletConnect(provider) ? provider : undefined;
    const checkGrant = walletConnect && (() => checkSigningGrant(walletConnect, address));
    if (checkGrant) await checkGrant();
    const mobileMetaMask = isMobileMetaMask();
    // Keep viem's typed-data validation and encoding. Use the provider's raw
    // response because viem treats code 5000 as a refusal for every wallet.
    const types = { EIP712Domain: getTypesForEIP712Domain({ domain: data.domain }), ...data.types };
    validateTypedData({ ...data, types });
    const payload = serializeTypedData({ ...data, types });
    const request = provider.request.bind(provider);
    async function sign() {
      try { return await request<Hex>({ method: 'eth_signTypedData_v4', params: [address, payload] }); }
      catch (error) {
        signal.throwIfAborted();
        const code = checkFailure(error, mobileMetaMask, 'eth_signTypedData_v4');
        if (walletConnect && code === 5000) throw new WalletRequestError('wallet_request_rejected', code, error);
        throw walletRequestError(error, code);
      }
    }
    return { sign, checkGrant };
  }

  return { assertActive, subscribeDisconnect, checkConnection, prepareSignature };
}
