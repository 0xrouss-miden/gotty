import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getCore, getWalletProviderRegistry, WalletProviderPriority } from '@dynamic-labs-sdk/client/core';
import { BaseError, InternalRpcError, UnknownRpcError } from 'viem';
import { fromDynamicWallet, verifiedEvmWallets } from '../src/dynamic.ts';
import { bindEvmWallet } from '../src/evm.ts';
import { connectEvmSigner } from '../src/index.ts';
import { createDynamicProvider } from './helpers/dynamic-provider.ts';
import { captureReports } from './helpers/notification-reports.ts';

const commitment = `0x01${'00'.repeat(31)}`;

function dynamicWallet(withEvents: boolean, onSignature?: () => void) {
  const fixture = createDynamicProvider({ withEvents });
  const { client } = fixture;
  const [selected] = verifiedEvmWallets(client);
  assert.ok(selected);
  const wallet = fromDynamicWallet({ client, wallet: selected, onSignature });
  return { ...fixture, wallet, connect: () => connectEvmSigner({ wallet, signal: new AbortController().signal }) };
}

test('a Dynamic notification failure cannot discard the wallet response or reject in the background', async t => {
  const reports = captureReports(t);
  const sync = new Error('UI'), asyncFailure = new Error('Telemetry');
  const { connect, state } = dynamicWallet(false, () => {
    if (!reports.length) throw sync;
    return Promise.reject(asyncFailure);
  });
  const signed = t.mock.fn(() => {});
  state.afterSignature = signed;
  const binding = await connect();
  t.after(() => binding.close());
  assert.ok(await binding.signer.signCommitment(commitment));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(signed.mock.callCount(), 2);
  assert.deepEqual(reports, [sync, asyncFailure]);
});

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

for (const change of ['removed', 'replaced']) {
  test('a Dynamic provider ' + change + ' during an account read cannot receive the signature request', async t => {
    const { client, connect, events, provider, state } = dynamicWallet(true);
    const registry = getWalletProviderRegistry(client);
    const first = await connect();
    const other = await connect();
    t.after(() => { first.close(); other.close(); });
    const register = (key: string) => registry.register({
      walletProvider: { ...provider, key }, priority: WalletProviderPriority.WALLET_SELF_ANNOUNCEMENT_STANDARD,
    });
    register('another-wallet');
    first.assertActive();
    const signed = t.mock.fn();
    state.afterSignature = signed;
    state.read = async () => {
      if (change === 'removed') registry.unregister(provider.key);
      else register(provider.key);
      return state.addresses;
    };
    await assert.rejects(async () => first.signer.signCommitment(commitment), { name: 'AbortError' });
    assert.equal(signed.mock.callCount(), 0);
    assert.ok(first.signal.aborted && other.signal.aborted);
    assert.equal(events.listenerCount('accountsChanged') + events.listenerCount('disconnected'), 0);
  });
}

test('closing a sibling leaves an eventless wallet subscribed to Dynamic provider changes', async t => {
  const { client, connect, provider } = dynamicWallet(false);
  const first = await connect();
  const active = await connect();
  t.after(() => active.close());
  first.close();
  active.assertActive();
  getWalletProviderRegistry(client).unregister(provider.key);
  assert.ok(active.signal.aborted);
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

test('only MetaMask QR interprets a wrapped disconnect or loss of account access across bindings', async t => {
  for (const [type, name, stage, rpcCode, terminal] of [
    ['qrCode', 'MetaMask', 'before', 4100, true],
    ['qrCode', 'MetaMask', 'before', 4900, true],
    ['qrCode', 'MetaMask', 'sign', 4900, true],
    ['qrCode', 'MetaMask', 'sign', 4100, false],
    ['qrCode', 'MetaMask', 'after', 4100, true],
    ['qrCode', 'MetaMask', 'after', 4900, true],
    ['qrCode', 'MetaMask', 'after', 4001, false],
    ['browserExtension', 'MetaMask', 'before', 4100, false],
    ['qrCode', 'External wallet', 'sign', 4900, false],
  ] as const) {
    const { connect, provider, state } = dynamicWallet(false);
    provider.walletProviderType = type;
    provider.metadata.displayName = name;
    const first = await connect(), sibling = await connect();
    t.after(() => { first.close(); sibling.close(); });
    const error = Object.assign(new Error('Wallet request failed'), { code: 53, rpcCode });
    const failRead = async () => { throw error; };
    if (stage === 'before') state.read = failRead;
    if (stage === 'sign') state.signError = new UnknownRpcError(error);
    const signed = t.mock.fn(() => { if (stage === 'after') state.read = failRead; });
    state.afterSignature = signed;
    await assert.rejects(async () => first.signer.signCommitment(commitment),
      terminal ? { name: 'AbortError' } : stage === 'sign' ? { cause: error } : /Could not read/);
    assert.equal(signed.mock.callCount(), Number(stage === 'after'));
    assert.equal(first.signal.aborted, terminal);
    assert.equal(sibling.signal.aborted, terminal);
  }
});

test('unsupported MetaMask QR signing methods report the wallet code and leave the session usable', async t => {
  const { connect, provider, state } = dynamicWallet(false);
  provider.walletProviderType = 'qrCode';
  provider.metadata.displayName = 'MetaMask';
  const binding = await connect();
  t.after(() => binding.close());
  for (const rpcCode of [4200, -32601]) {
    const cause = Object.assign(new Error('Unsupported method'), { code: 53, rpcCode });
    state.signError = cause;
    await assert.rejects(async () => binding.signer.signCommitment(commitment),
      { name: 'WalletRequestError', code: 'wallet_method_unsupported', providerCode: rpcCode, cause });
  }
  state.signError = undefined;
  assert.ok(await binding.signer.signCommitment(commitment));
});

test('wrapped Dynamic account failures revoke sibling bindings only on confirmed loss of access', async t => {
  const canceled = Object.assign(new Error('Aborted', { cause: { code: 4900 } }), { name: 'AbortError' });
  const wrapped = (code: number) => new InternalRpcError(Object.assign(new Error('Wallet request failed'), { code }));
  const cycle = new Error('Unresolved request');
  cycle.cause = cycle;
  const nested = (depth: number) => Array.from({ length: depth }).reduce<Error>(
    cause => new Error('Wrapped', { cause }), Object.assign(new Error('Disconnected'), { code: 4900 }));
  for (const [failure, terminal] of [
    [new Error('Disconnected', { cause: { code: 4900 } }), true],
    [{ code: 'UNKNOWN_ERROR', info: { error: { code: 4100 } } }, true],
    [new UnknownRpcError(new Error('Lost permission', { cause: { code: 4100 } })), true],
    [wrapped(4900), true], [wrapped(4100), true], [wrapped(4001), false],
    [new InternalRpcError(canceled), false],
    [nested(7), true], [nested(8), false], [cycle, false],
    [canceled, false],
    [new BaseError('Wallet call interrupted', { cause: canceled }), false],
    [new Error('Unavailable', { cause: { code: 429 } }), false],
  ] as const) {
    const { connect, state } = dynamicWallet(false);
    const first = await connect(), sibling = await connect();
    t.after(() => { first.close(); sibling.close(); });
    const signed = t.mock.fn();
    state.afterSignature = signed;
    state.read = async () => { throw failure; };
    await assert.rejects(async () => first.signer.signCommitment(commitment), terminal ? { name: 'AbortError' } : /Could not read/);
    assert.equal(first.signal.aborted, terminal);
    assert.equal(sibling.signal.aborted, terminal);
    assert.equal(signed.mock.callCount(), 0);
    state.read = undefined;
    if (!terminal) assert.ok(await sibling.signer.signCommitment(commitment));
  }
});

test('WalletConnect accepts a scoped account without a chains list and keeps lookup errors separate from refusals', async t => {
  const { connect, provider, state, grant } = dynamicWallet(false);
  provider.walletProviderType = 'walletConnect';
  Object.assign(provider, { getSession: () => ({ namespaces: { eip155: { accounts: grant.accounts, methods: grant.methods } } }) });
  const binding = await connect();
  t.after(() => binding.close());
  const signed = t.mock.fn();
  state.afterSignature = signed;
  const lookup = Object.assign(new Error('Network unavailable'), { code: 4001 });
  const read = provider.getActiveNetworkId;
  provider.getActiveNetworkId = async () => { throw lookup; };
  await assert.rejects(async () => binding.signer.signCommitment(commitment), error => {
    assert.ok(error instanceof Error && error.name !== 'WalletRequestError');
    assert.equal(error.cause, lookup);
    return true;
  });
  assert.equal(signed.mock.callCount(), 0);
  provider.getActiveNetworkId = read;
  assert.ok(await binding.signer.signCommitment(commitment));
  assert.equal(signed.mock.callCount(), 1);
});

test('a refused Dynamic signature leaves another connection to the same wallet usable', async t => {
  const { connect, state } = dynamicWallet(false);
  const first = await connect(), sibling = await connect();
  t.after(() => { first.close(); sibling.close(); });
  state.signError = Object.assign(new Error('User declined'), { code: 4001 });
  await assert.rejects(async () => first.signer.signCommitment(commitment), { code: 'wallet_request_rejected' });
  state.signError = undefined;
  assert.ok(await sibling.signer.signCommitment(commitment));
  first.assertActive();
});

test('the compiled Dynamic connector distinguishes a post-sign read refusal from loss of the wallet', async t => {
  const { connectEvmSigner } = await import('@gotty/miden');
  const { fromDynamicWallet, verifiedEvmWallets } = await import('@gotty/miden/dynamic');
  const { client, state } = createDynamicProvider();
  const wallet = fromDynamicWallet({ client, wallet: verifiedEvmWallets(client)[0] });
  const signal = new AbortController().signal;
  const first = await connectEvmSigner({ wallet, signal });
  const sibling = await connectEvmSigner({ wallet, signal });
  t.after(() => { first.close(); sibling.close(); });
  const refused = Object.assign(new Error('Read canceled'), { code: 4001 });
  const signed = t.mock.fn(() => { state.read = async () => { throw refused; }; });
  state.afterSignature = signed;
  await assert.rejects(async () => first.signer.signCommitment(commitment), { message: /Could not read/, cause: refused });
  assert.equal(signed.mock.callCount(), 1);
  state.read = undefined;
  state.afterSignature = undefined;
  assert.ok(await sibling.signer.signCommitment(commitment));
  state.read = async () => { throw new InternalRpcError(Object.assign(new Error('Disconnected'), { code: 4900 })); };
  await assert.rejects(async () => sibling.signer.signCommitment(commitment), { name: 'AbortError' });
  assert.equal(first.signal.aborted, true);
  assert.equal(sibling.signal.aborted, true);
});

test('a late address or signature response from a closed Dynamic binding cannot revoke its active sibling', async t => {
  for (const stage of ['read', 'sign']) {
    const { connect, state, provider } = dynamicWallet(false);
    provider.walletProviderType = 'qrCode';
    provider.metadata.displayName = 'MetaMask';
    const closed = await connect(), active = await connect();
    t.after(() => { closed.close(); active.close(); });
    const request = provider.request;
    let release!: () => void;
    const started = new Promise<void>(start => {
      if (stage === 'read') state.read = () => new Promise<string[]>(resolve => { release = () => resolve([]); start(); });
      else provider.request = () => new Promise<never>((_, reject) => {
        release = () => reject(Object.assign(new Error('Disconnected'), { code: 53, rpcCode: 4900 }));
        start();
      });
    });
    const pending = Promise.resolve(closed.signer.signCommitment(commitment));
    await started;
    closed.close();
    await assert.rejects(pending, { name: 'AbortError' });
    state.read = undefined;
    provider.request = request;
    release();
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.ok(await active.signer.signCommitment(commitment));
  }
});
