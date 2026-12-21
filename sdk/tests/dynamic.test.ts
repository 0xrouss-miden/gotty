import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createDynamicClient, JwtVerifiedCredentialFormatEnum } from '@dynamic-labs-sdk/client';
import { createWalletProviderEventEmitter, getCore, getWalletProviderRegistry, WalletProviderPriority } from '@dynamic-labs-sdk/client/core';
import type { EvmWalletProvider } from '@dynamic-labs-sdk/evm';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { fromDynamicWallet, verifiedEvmWallets } from '../src/dynamic.ts';
import { bindEvmWallet } from '../src/evm.ts';
import { connectEvmSigner } from '../src/index.ts';

const commitment = `0x01${'00'.repeat(31)}`;

function dynamicWallet(withEvents: boolean) {
  const account = privateKeyToAccount(generatePrivateKey());
  const environmentId = 'offline-test';
  const client = createDynamicClient({ environmentId, autoInitialize: false, instrumentation: { enabled: false } });
  const state: { addresses: string[]; read?: () => Promise<string[]>; signError?: Error; afterSignature?: () => void } = {
    addresses: [account.address],
  };
  const key = 'externalevm:browserExtension';
  getCore(client).state.set({
    token: 'offline-fixture', walletProviderKeyMap: { credential: key },
    user: { id: 'user', projectEnvironmentId: environmentId, verifiedCredentials: [{
      id: 'credential', chain: 'eip155', address: account.address,
      format: JwtVerifiedCredentialFormatEnum.Blockchain, signInEnabled: true,
    }] },
  });
  const events = createWalletProviderEventEmitter({ setupEventListeners() {}, removeEventListeners() {} }).getEventEmitter()!;
  const provider: EvmWalletProvider = {
    key, chain: 'EVM', groupKey: key, metadata: { displayName: 'External wallet', icon: '' },
    walletProviderType: 'browserExtension', events: withEvents ? events : undefined,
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
  getWalletProviderRegistry(client).register({ walletProvider: provider, priority: WalletProviderPriority.WINDOW_INJECT });
  const [selected] = verifiedEvmWallets(client);
  assert.ok(selected);
  const wallet = fromDynamicWallet({ client, wallet: selected });
  return { client, events, state, wallet, address: account.address, connect: () => connectEvmSigner({ wallet, signal: new AbortController().signal }) };
}

test('a known Dynamic wallet still checks the connected address and the original login without signing', async () => {
  for (const change of ['login', 'address']) {
    const { client, connect, state, wallet } = dynamicWallet(false);
    const first = await connect();
    const publicKey = first.signer.publicKey;
    assert.ok(publicKey);
    first.close();
    let signatures = 0;
    state.afterSignature = () => { signatures++; };
    const known = await bindEvmWallet(wallet, new AbortController().signal, publicKey);
    await known.checkWallet();
    if (change === 'login') getCore(client).state.set({ user: { ...client.user!, sessionId: 'other-login' } });
    else state.addresses = [];
    await assert.rejects(known.checkWallet(), { name: 'AbortError' });
    assert.equal(known.signal.aborted, true);
    assert.equal(signatures, 0);
  }
});

test('Dynamic provider events end the selected wallet binding while its login credential stays verified', async () => {
  for (const event of ['accountsChanged', 'disconnected'] as const) {
    const { address, client, connect, events } = dynamicWallet(true);
    assert.equal(events.listenerCount('disconnected'), 0);
    const first = await connect();
    const active = await connect();
    first.close();
    events.emit('accountsChanged', { addresses: [address.toLowerCase()] });
    active.assertActive();

    if (event === 'accountsChanged') events.emit(event, { addresses: [] });
    else events.emit(event);
    assert.equal(verifiedEvmWallets(client).length, 1);
    assert.equal(active.signal.aborted, true, event);
    assert.throws(active.assertActive, { name: 'AbortError' });
    assert.equal(events.listenerCount('accountsChanged') + events.listenerCount('disconnected'), 0);
  }
});

test('a Dynamic wallet without events can retry a read error but a verified account loss closes every binding', async () => {
  const { address, connect, state } = dynamicWallet(false);
  const first = await connect();
  const second = await connect();
  state.read = async () => { throw new Error('Temporary provider transport failure'); };
  await assert.rejects(async () => first.signer.signCommitment(commitment));
  first.assertActive();
  state.read = undefined;
  assert.ok(await first.signer.signCommitment(commitment));

  state.afterSignature = () => { state.addresses = []; };
  await assert.rejects(async () => first.signer.signCommitment(commitment), { name: 'AbortError' });
  assert.equal(first.signal.aborted, true);
  assert.equal(second.signal.aborted, true);
  state.addresses = [address];
  await assert.rejects(connect(), { name: 'AbortError' });
});

test('explicit loss of Dynamic provider account access ends an eventless binding', async () => {
  for (const [request, code, terminal] of [
    ['accounts', 4100, true], ['accounts', 4900, true], ['sign', 4900, true], ['sign', 4100, false],
  ] as const) {
    const { connect, state } = dynamicWallet(false);
    const active = await connect();
    const error = Object.assign(new Error('Provider request refused'), { code });
    if (request === 'accounts') state.read = async () => { throw error; };
    else state.signError = error;
    await assert.rejects(async () => active.signer.signCommitment(commitment));
    assert.equal(active.signal.aborted, terminal, `${request} error ${code}`);
    if (terminal) assert.throws(active.assertActive, { name: 'AbortError' });
    active.close();
  }
});

test('a late address read from a closed Dynamic binding cannot revoke its active sibling', async () => {
  const { connect, state } = dynamicWallet(false);
  const closed = await connect();
  const active = await connect();
  let release!: (addresses: string[]) => void;
  const started = new Promise<void>(started => {
    state.read = () => new Promise<string[]>(resolve => { release = resolve; started(); });
  });
  const pending = Promise.resolve(closed.signer.signCommitment(commitment));
  await started;
  closed.close();
  await assert.rejects(pending, { name: 'AbortError' });
  state.read = undefined;
  release([]);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.ok(await active.signer.signCommitment(commitment));
  active.close();
});
