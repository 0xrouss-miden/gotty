import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { createDynamicClient, JwtVerifiedCredentialFormatEnum } from '@dynamic-labs-sdk/client';
import { createWalletProviderEventEmitter, getCore, getWalletProviderRegistry, WalletProviderPriority } from '@dynamic-labs-sdk/client/core';
import type { EvmWalletProvider } from '@dynamic-labs-sdk/evm';
import { BaseError, InternalRpcError, UnknownRpcError } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { fromDynamicWallet, verifiedEvmWallets, type StepUpChallenge } from '../src/dynamic.ts';
import { verifyEmbeddedSignature } from '../src/evm/dynamic-step-up.ts';
import { bindEvmWallet } from '../src/evm.ts';
import { connectEvmSigner } from '../src/index.ts';
import type { AccountSigner } from '../src/miden/guardian/authority.ts';
import { captureReports } from './helpers/notification-reports.ts';

const commitment = `0x01${'00'.repeat(31)}`;

function dynamicWallet(withEvents: boolean, onSignature?: () => void) {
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
  const wallet = fromDynamicWallet({ client, wallet: selected, onSignature });
  return { client, events, state, wallet, address: account.address, connect: () => connectEvmSigner({ wallet, signal: new AbortController().signal }) };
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

function embeddedDialog() {
  const stop = new AbortController();
  const calls: string[] = [];
  const services = {
    signal: stop.signal,
    check() { stop.signal.throwIfAborted(); },
    passkey: async () => calls.push('passkey'),
    totp: async (code: string) => calls.push('totp ' + code),
    async sendEmail() { calls.push('send'); return async (code: string) => calls.push('email ' + code); },
  };
  const credentials = ['unsupported', 'email', 'totp', 'passkey'].map(format => ({ id: format, format }));
  return { stop, calls, services, requirement: { isRequired: true, credentials } };
}

test('embedded verification selects the recommended supported credential and waits for verification', async () => {
  for (const [defaultCredentialId, expected] of [['passkey', ['passkey']], ['totp', ['totp 123']], ['unsupported', ['send', 'email 123']]] as const) {
    const { requirement, services, calls } = embeddedDialog();
    let expired: StepUpChallenge | undefined;
    await verifyEmbeddedSignature({ ...requirement, defaultCredentialId }, { ...services, async onStepUp(challenge, signal) {
      expired = challenge;
      assert.equal(signal.aborted, false);
      if (challenge.method === 'email') {
        await assert.rejects(challenge.verify('123'), /Request a code/);
        await challenge.send!();
      } else assert.equal(challenge.send, undefined);
      await challenge.verify('123');
    } });
    assert.deepEqual(calls, expected);
    await assert.rejects(expired!.verify('123'), { name: 'AbortError' });
    assert.deepEqual(calls, expected);
  }
});

test('only the latest Dynamic email request can verify when send responses arrive out of order', async () => {
  const { requirement, services, calls } = embeddedDialog();
  let releaseFirst!: () => void;
  const firstResponse = new Promise<void>(resolve => { releaseFirst = resolve; });
  let count = 0;
  await verifyEmbeddedSignature(requirement, {
    ...services,
    async sendEmail() {
      const request = ++count;
      if (request === 1) await firstResponse;
      return async (code: string) => calls.push(request + ' ' + code);
    },
    async onStepUp(challenge) {
      const first = challenge.send!();
      await challenge.send!();
      releaseFirst();
      await first;
      await challenge.verify('123');
    },
  });
  assert.deepEqual(calls, ['2 123']);
});

test('resending a Dynamic code supersedes a pending verification', async () => {
  const { requirement, services } = embeddedDialog();
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  await assert.rejects(verifyEmbeddedSignature(requirement, {
    ...services,
    async sendEmail() { return () => pending; },
    async onStepUp(challenge) {
      await challenge.send!();
      const previous = challenge.verify('123');
      await challenge.send!();
      finish();
      await assert.rejects(previous, /latest code/);
    },
  }), /Complete Dynamic/);
});

test('embedded verification cannot proceed without the required handler, method or completed challenge', async () => {
  const { requirement, services, calls } = embeddedDialog();
  await verifyEmbeddedSignature({ ...requirement, isRequired: false }, services);
  await assert.rejects(verifyEmbeddedSignature(requirement, services), /onStepUp/);
  const empty = { ...services, onStepUp: async () => {} };
  await assert.rejects(verifyEmbeddedSignature({ ...requirement, credentials: [] }, empty), /no supported/);
  await assert.rejects(verifyEmbeddedSignature(requirement, empty), /Complete Dynamic/);
  assert.deepEqual(calls, []);
});

test('canceling an unanswered embedded prompt expires both email callbacks', async () => {
  const { stop, services, requirement, calls } = embeddedDialog();
  let prompt!: StepUpChallenge;
  const result = verifyEmbeddedSignature(requirement, { ...services, onStepUp(challenge) {
    prompt = challenge;
    return new Promise<void>(() => {});
  } });
  stop.abort();
  await assert.rejects(result, { name: 'AbortError' });
  await assert.rejects(prompt.send!(), { name: 'AbortError' });
  await assert.rejects(prompt.verify('123'), { name: 'AbortError' });
  assert.deepEqual(calls, []);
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

type Spend = NonNullable<AccountSigner['signCommitmentWithSignal']>;

// Use the packaged connector for spending and the mock chain's signer for session authentication.
async function dynamicClaim(t: TestContext, wrap?: (sign: Spend) => Spend) {
  const { connectEvmSigner } = await import('@gotty/miden');
  const { fromDynamicWallet, verifiedEvmWallets } = await import('@gotty/miden/dynamic');
  const { NoteFile } = await import('@miden-sdk/miden-sdk');
  const { createGuardianFixture } = await import('./helpers/swap-fixture.ts');
  const { client, state } = dynamicWallet(false);
  const wallet = fromDynamicWallet({ client, wallet: verifiedEvmWallets(client)[0] });
  const binding = await connectEvmSigner({ wallet, signal: new AbortController().signal });
  t.after(() => binding.close());
  const signer: AccountSigner = binding.signer;
  assert.ok(signer.signCommitmentWithSignal);
  const spend = signer.signCommitmentWithSignal;
  const { session, controls, chain, device, secondId, receive, drafts, otherDraft, header, post } =
    await createGuardianFixture(t, wrap ? wrap(spend) : spend);
  controls.allowJournal = true;
  await device.notes.import(NoteFile.fromInputNote((await chain.notes.get(secondId))!.toInputNote()));
  drafts.delete(otherDraft.id);
  const prepare = () => session.prepareClaim(secondId, { faucetId: receive.faucetId, confirmDisclosure: async () => true });
  return { session, state, header, post, prepare };
}

test('cancellation during each Dynamic wallet check identifies an unsigned claim only before signing', async t => {
  const { ReviewCanceledError } = await import('@gotty/miden');
  const { RpcClient } = await import('@miden-sdk/miden-sdk');
  const { session, state, header, post, prepare } = await dynamicClaim(t);
  const writes = post.mock.callCount();
  let onHeight: (() => void) | undefined;
  t.mock.method(RpcClient.prototype, 'getBlockHeaderByNumber', async (block?: number) => {
    if (block === undefined) onHeight?.();
    return header;
  });
  for (const boundary of [1, 2, 'accounts', 3, 'signed']) {
    const review = await prepare();
    const cancel = () => session.cancelReview(review.id);
    let heights = 0, prompts = 0;
    state.read = async () => {
      if (boundary === 'accounts') cancel();
      return state.addresses;
    };
    state.afterSignature = () => { prompts++; cancel(); };
    await assert.rejects(session.authorize(review.id, undefined, undefined, () => {
      onHeight = () => { if (++heights === boundary) cancel(); };
    }), error => {
      assert.ok(error instanceof DOMException && error.name === 'AbortError');
      if (boundary === 'signed') assert.ok(!(error instanceof ReviewCanceledError));
      else {
        assert.ok(error instanceof ReviewCanceledError, 'canceled at ' + boundary);
        assert.equal(error.unsignedProposalId, review.id);
      }
      return true;
    });
    onHeight = undefined;
    assert.equal(prompts, Number(boundary === 'signed'));
    assert.equal(post.mock.callCount(), writes);
  }
});

test('only the initial Dynamic account read can identify an unsigned claim', async t => {
  const { ReviewPreflightError } = await import('@gotty/miden');
  const { session, state, post, prepare } = await dynamicClaim(t);
  const writes = post.mock.callCount();
  const review = await prepare();
  const offline = async () => { throw new Error('Account lookup unavailable'); };
  const signed = t.mock.fn(() => { state.read = offline; });
  state.afterSignature = signed;
  state.read = offline;
  await assert.rejects(session.authorize(review.id), error => {
    assert.ok(error instanceof ReviewPreflightError);
    assert.equal(error.code, 'review_wallet_unavailable');
    assert.equal(error.unsignedProposalId, review.id);
    return true;
  });
  assert.equal(signed.mock.callCount(), 0);

  state.read = undefined;
  // The same lookup now fails after signing, then before the next request.
  for (let attempt = 0; attempt < 2; attempt++) {
    await assert.rejects(session.authorize(review.id), error => {
      assert.ok(error instanceof Error && !(error instanceof ReviewPreflightError));
      assert.match(error.message, /Could not read the accounts/);
      assert.match(error.message, /Check the status of any pending request before signing again/);
      return true;
    });
    assert.equal(signed.mock.callCount(), 1);
    assert.equal(post.mock.callCount(), writes);
  }
});

test('a single refusal from the Dynamic spending prompt identifies the fresh proposal', async t => {
  const { SpendingSignatureRejectedError } = await import('@gotty/miden');
  const { session, state, post, prepare } = await dynamicClaim(t);
  const review = await prepare();
  const writes = post.mock.callCount();
  state.signError = Object.assign(new Error('Declined'), { code: 4001 });
  await assert.rejects(session.authorize(review.id), error => {
    assert.ok(error instanceof SpendingSignatureRejectedError);
    assert.equal(error.proposalId, review.id);
    return true;
  });
  assert.equal(post.mock.callCount(), writes);
});

for (const failure of ['account read', 'refusal']) {
  test('a delegated Dynamic ' + failure + ' cannot clear a signature lost in the same authorization', async t => {
    const { ReviewExpiredError, SpendingSignatureRejectedError, WalletRequestError } = await import('@gotty/miden');
    const { RpcClient } = await import('@miden-sdk/miden-sdk');
    let delegatedAgain = false;
    const { session, state, post, prepare, header } = await dynamicClaim(t, sign => async (...args) => {
      await sign(...args);
      // The wrapper loses the first result and delegates again. The second
      // request cannot establish what happened to the first signature.
      delegatedAgain = true;
      return sign(...args);
    });
    const writes = post.mock.callCount();
    const review = await prepare();
    const signed = t.mock.fn(() => {
      if (failure === 'refusal') state.signError = Object.assign(new Error('Declined'), { code: 4001 });
    });
    state.afterSignature = signed;
    state.read = async () => {
      if (delegatedAgain && failure === 'account read') throw new Error('Second account lookup unavailable');
      return state.addresses;
    };
    await assert.rejects(session.authorize(review.id), error => {
      assert.ok(error instanceof Error && !('unsignedProposalId' in error));
      if (failure === 'refusal') {
        assert.ok(error instanceof WalletRequestError && !(error instanceof SpendingSignatureRejectedError));
      } else assert.match(error.message, /Could not read the accounts/);
      return true;
    });

    assert.ok(review.expiresAt !== undefined);
    t.mock.method(RpcClient.prototype, 'getBlockHeaderByNumber', async (block?: number) =>
      block === undefined ? { blockNum: () => review.expiresAt } : header);
    await assert.rejects(session.authorize(review.id), error => {
      assert.ok(error instanceof ReviewExpiredError && !('unsignedProposalId' in error));
      return true;
    });
    assert.equal(signed.mock.callCount(), 1);
    assert.equal(post.mock.callCount(), writes);
  });
}

test('the compiled Dynamic connector distinguishes a post-sign read refusal from loss of the wallet', async t => {
  const { connectEvmSigner } = await import('@gotty/miden');
  const { fromDynamicWallet, verifiedEvmWallets } = await import('@gotty/miden/dynamic');
  const { client, state } = dynamicWallet(false);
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
