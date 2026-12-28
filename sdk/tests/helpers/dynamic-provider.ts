import assert from 'node:assert/strict';
import { createDynamicClient, JwtVerifiedCredentialFormatEnum } from '@dynamic-labs-sdk/client';
import { createWalletProviderEventEmitter, getCore, getWalletProviderRegistry, WalletProviderPriority } from '@dynamic-labs-sdk/client/core';
import type { EvmWalletProvider } from '@dynamic-labs-sdk/evm';
import { createWalletClient, custom } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

export function createDynamicProvider({ withEvents, embedded }: { withEvents?: boolean; embedded?: boolean } = {}) {
  const account = privateKeyToAccount(generatePrivateKey());
  const environmentId = 'offline-test';
  const client = createDynamicClient({ environmentId, autoInitialize: false, instrumentation: { enabled: false } });
  const state: { addresses: string[]; read?: () => Promise<string[]>; signError?: Error; afterSignature?: () => void } = {
    addresses: [account.address],
  };
  const key = embedded ? 'dynamicwaasevm:embeddedWallet' : 'externalevm:browserExtension';
  getCore(client).state.set({
    token: 'offline-fixture', walletProviderKeyMap: { credential: key },
    user: { id: 'user', projectEnvironmentId: environmentId, verifiedCredentials: [{
      id: 'credential', chain: 'eip155', address: account.address,
      format: JwtVerifiedCredentialFormatEnum.Blockchain, signInEnabled: true,
    }] },
  });
  const events = createWalletProviderEventEmitter({ setupEventListeners() {}, removeEventListeners() {} }).getEventEmitter()!;
  const grant = { accounts: ['eip155:1:' + account.address], methods: ['eth_signTypedData_v4'], chains: ['eip155:1'] };
  const provider: EvmWalletProvider = {
    key, chain: 'EVM', groupKey: key, metadata: { displayName: embedded ? 'Embedded wallet' : 'External wallet', icon: '' },
    walletProviderType: embedded ? 'embeddedWallet' : 'browserExtension', events: withEvents ? events : undefined,
    async getActiveNetworkId() { return { networkId: '1' }; },
    async getConnectedAddresses() {
      return { addresses: state.read ? await state.read() : state.addresses };
    },
    async request<T>({ method, params }: { method: string; params: unknown[] }) {
      assert.equal(method, 'eth_signTypedData_v4');
      assert.equal(params[0], account.address);
      assert.equal(typeof params[1], 'string');
      if (state.signError) throw state.signError;
      const signature = await account.signTypedData(JSON.parse(String(params[1])));
      state.afterSignature?.();
      return signature as T;
    },
  };
  Object.assign(provider, { getSession: () => ({ namespaces: { eip155: grant } }) });
  if (embedded) Object.assign(provider, {
    async createViemWalletClient() {
      return createWalletClient({ account: account.address, transport: custom({ request: provider.request! }, { retryCount: 0 }) });
    },
  });
  getWalletProviderRegistry(client).register({ walletProvider: provider, priority: WalletProviderPriority.WINDOW_INJECT });
  return { client, events, state, provider, grant, address: account.address };
}
