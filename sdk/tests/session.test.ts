import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MidenPilotWallet } from '@gotty/miden/miden';
import { MidenClient } from '@miden-sdk/miden-sdk';
import { GuardianHttpClient, type ProposalToSign } from '@openzeppelin/guardian-client';
import { GuardianSession, WebCryptoSessionKey } from '@openzeppelin/miden-multisig-client';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { connectEvmSigner, connectMiden, fromEip1193, fromTypedDataSigner, GuardianSessionEndedError, midenTestnet } from '../src/index.ts';
import { createAccountAuthority } from '../src/miden/guardian/authority.ts';
import { guardGuardianExecution, guardGuardianDispatch } from '../src/miden/guardian/client-compat.ts';
import { AccountObserver } from '../src/miden/account/observer.ts';

const accountId = '0xb9ed5b35ce20a1016f70b64e54aad7';
const proposal = { accountId, commitment: '0x01' + '00'.repeat(31), txSummary: 'AQ==', guardianEndpoint: 'https://guardian.invalid' };

test('invalid or unavailable proving stops before the host wallet is contacted', async t => {
  const request = t.mock.fn(async () => { throw new Error('Wallet contacted'); });
  const wallet = fromEip1193({ address: '0x0000000000000000000000000000000000000001', provider: { request } });
  const signal = new AbortController().signal;
  for (const proving of [null, 'LOCAL', false, {}, 'automatic']) {
    await assert.rejects(connectMiden({ wallet, signal, proving: proving as 'local' }), /proving option/);
  }
  for (const invalid of [null, [], 'local']) {
    await assert.rejects(connectMiden(invalid as never), /connection options/);
  }
  const worker = Object.getOwnPropertyDescriptor(globalThis, 'Worker');
  Object.defineProperty(globalThis, 'Worker', { configurable: true, value: undefined });
  try {
    await assert.rejects(connectMiden({ wallet, signal, proving: 'local' }), /Web Worker/);
  } finally {
    if (worker) Object.defineProperty(globalThis, 'Worker', worker);
    else Reflect.deleteProperty(globalThis, 'Worker');
  }
  assert.equal(request.mock.callCount(), 0);
  const options = { wallet, signal, hostPreference: 'existing option' };
  await assert.rejects(connectMiden(options), /Wallet contacted/);
  assert.ok(request.mock.callCount() > 0);
});

test('opening a wallet directly preserves its local proving preference on class and non-enumerable options', async t => {
  const { binding } = await connectedSigner();
  t.after(() => binding.close());
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'Worker');
  Object.defineProperty(globalThis, 'Worker', { configurable: true, value: undefined });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'Worker', previous);
    else Reflect.deleteProperty(globalThis, 'Worker');
  });
  class LocalOptions {
    get proving() { return 'local' as const; }
  }
  const own = { proving: 'local' as const };
  Object.defineProperty(own, 'proving', { enumerable: false });
  const assertHost = () => { throw new Error('Host contacted before checking the local prover'); };
  for (const options of [new LocalOptions(), own]) {
    await assert.rejects(MidenPilotWallet.open(midenTestnet, binding.signer, assertHost, undefined, options), /Web Worker/);
  }
  Object.defineProperty(globalThis, 'Worker', { configurable: true, value: class {} });
  const canceled = AbortSignal.abort();
  class ClosedDevice extends LocalOptions { get signal() { return canceled; } }
  Object.defineProperty(own, 'signal', { value: canceled, enumerable: false });
  for (const options of [new ClosedDevice(), own]) {
    await assert.rejects(MidenPilotWallet.open(midenTestnet, binding.signer, assertHost, undefined, options), { name: 'AbortError' });
  }
});

test('connecting preserves the selected network while the EVM wallet signs', async t => {
  const { connectMiden, fromTypedDataSigner } = await import('@gotty/miden');
  let transport = 'https://selected.example';
  class Network {
    guardianUrl = midenTestnet.guardianUrl;
    tokenId = midenTestnet.tokenId;
    get rpcUrl() { return 'https://rpc.example'; }
    get proverUrl() { return 'https://prover.example'; }
    get noteTransportUrl() { return transport; }
  }
  const confirmedTransport = transport;
  const account = privateKeyToAccount(generatePrivateKey());
  const wallet = fromTypedDataSigner({ address: account.address, signTypedData(data) {
    transport = 'https://changed.example';
    return account.signTypedData(data);
  } });
  const observed = new Error('Opened the selected network');
  const create = t.mock.method(MidenClient, 'create', async (options: Parameters<typeof MidenClient.create>[0]) => {
    assert.equal(options?.noteTransportUrl, confirmedTransport);
    assert.equal(options?.rpcUrl, 'https://rpc.example');
    assert.equal(options?.proverUrl, 'https://prover.example');
    throw observed;
  });
  await assert.rejects(connectMiden({ wallet, signal: new AbortController().signal, network: new Network() }), error => error === observed);
  assert.equal(create.mock.callCount(), 1);
});

test('a late provider response from a canceled approval cannot close a re-used wallet binding', async () => {
  const account = privateKeyToAccount(generatePrivateKey());
  const id = proposal.commitment;
  for (const result of ['removed', 'disconnected', 'unauthorized'] as const) {
    let hold = false;
    let reached!: () => void, release!: () => void;
    const reading = new Promise<void>(resolve => { reached = resolve; });
    const stopped = new Promise<void>(resolve => { release = resolve; });
    const wallet = fromEip1193({ address: account.address, provider: { async request(request) {
      if (request.method !== 'eth_accounts') return account.signTypedData(JSON.parse(request.params[1]));
      if (!hold) return [account.address];
      hold = false;
      reached();
      await stopped;
      if (result === 'removed') return [];
      throw Object.assign(new Error('Previous request failed'), { code: result === 'disconnected' ? 4900 : 4100 });
    } } });
    const binding = await connectEvmSigner({ wallet, signal: new AbortController().signal });
    const authority = createAccountAuthority(binding.signer, binding.assertActive, binding.signal);
    const operation = new AbortController();
    let prompts = 0;
    const approve = (signal: AbortSignal) => authority.approve(proposal, signal,
      () => Promise.resolve(authority.signer.signCommitment(id)), async () => {}, () => { prompts++; });
    hold = true;
    const approval = approve(operation.signal);
    await reading;
    operation.abort();
    await assert.rejects(approval, { name: 'AbortError' });
    assert.equal(prompts, 0, 'Reading the selected account did not request a spending signature');
    assert.ok(await approve(binding.signal));
    assert.equal(prompts, 1);
    release();
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(binding.signal.aborted, false, result);
    binding.close();
  }
});

async function connectedSigner() {
  const account = privateKeyToAccount(generatePrivateKey());
  const host = new AbortController();
  let signatures = 0;
  const wallet = fromTypedDataSigner({ address: account.address, signTypedData: data => {
    signatures++;
    return account.signTypedData(data);
  } });
  const binding = await connectEvmSigner({ wallet, signal: host.signal });
  const authority = createAccountAuthority(binding.signer, binding.assertActive, binding.signal);
  const guardian = new GuardianHttpClient('https://guardian.invalid');
  guardian.setSigner(authority.signer);
  return { authority, binding, guardian, host, signatures: () => signatures };
}

test('ending a session still revokes its grant while a canceled payment drains', async t => {
  const { binding, guardian } = await connectedSigner();
  t.after(() => binding.close());
  const grant = new GuardianSession(await WebCryptoSessionKey.generate(), binding.signer.commitment,
    Math.floor(Date.now() / 1000) + 3600, 'maker');
  guardian.setSession(grant);
  const transport = t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(String(url), 'https://guardian.invalid/session/logout');
    assert.equal(init.method, 'POST');
    return Response.json({ revoked: true });
  });
  const operation = new AbortController();
  const check = () => operation.signal.throwIfAborted();
  await guardGuardianDispatch(guardian, check, async () => assert.fail('Unexpected payment write'), async () => {
    operation.abort();
    assert.equal(await guardian.revokeSession(grant), true);
  });
  assert.equal(transport.mock.callCount(), 1);
  assert.equal(guardian.getSession(), null);
});

test('canceling while the delegated key signs an acknowledgment prevents its HTTP POST', async t => {
  const { authority, binding, guardian, signatures } = await connectedSigner();
  t.after(() => binding.close());
  const grant = new GuardianSession(await WebCryptoSessionKey.generate(), binding.signer.commitment,
    Math.floor(Date.now() / 1000) + 3600, 'maker');
  guardian.setSession(grant);
  const operation = new AbortController();
  const sign = grant.signRequest.bind(grant);
  const signed = t.mock.method(grant, 'signRequest', async (...args: Parameters<typeof sign>) => {
    const signature = await sign(...args);
    operation.abort();
    return signature;
  });
  const transport = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected HTTP request'); });
  const before = signatures();
  await assert.rejects(authority.readOnly(() => guardGuardianExecution(guardian, () => operation.signal.throwIfAborted(),
    () => guardian.pushDelta({ accountId, nonce: 1, prevCommitment: '0x' + '00'.repeat(32), deltaPayload: { data: 'AA==' },
      status: { status: 'candidate', timestamp: new Date().toISOString() } }))), { name: 'AbortError' });
  assert.equal(signed.mock.callCount(), 1);
  assert.equal(transport.mock.callCount(), 0);
  assert.equal(signatures(), before);
  assert.equal(guardian.getSession(), grant);
});

test('revoking a checkout discards HTTP authentication returned by its wallet fallback', async t => {
  const { binding, guardian } = await connectedSigner();
  t.after(() => binding.close());
  const operation = new AbortController();
  const fallback = t.mock.fn(async (...args: Parameters<NonNullable<typeof binding.signer.signRequest>>) => {
    const signature = await binding.signer.signRequest!(...args);
    operation.abort();
    return signature;
  });
  const authority = createAccountAuthority({ ...binding.signer, signRequest: fallback }, binding.assertActive, binding.signal);
  guardian.setSigner(authority.signer);
  const transport = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected HTTP request'); });
  await assert.rejects(authority.withExecutionSignal(operation.signal, () => guardGuardianExecution(guardian,
    () => operation.signal.throwIfAborted(), () => guardian.pushDelta({ accountId, nonce: 1, prevCommitment: '0x' + '00'.repeat(32),
      deltaPayload: { data: 'AA==' }, status: { status: 'candidate', timestamp: new Date().toISOString() } }))), { name: 'AbortError' });
  assert.equal(fallback.mock.callCount(), 1);
  assert.equal(transport.mock.callCount(), 0);
  assert.equal(binding.signal.aborted, false);
});

for (const reason of ['expired', 'revoked', 'rejected'] as const) {
  test(`an account watch ends once when its grant is ${reason}, without prompting the host wallet`, { timeout: 5000 }, async t => {
    const { authority, binding, guardian, host, signatures } = await connectedSigner();
    t.after(() => { authority.close(); binding.close(); });
    const code = reason === 'revoked' ? 'session_revoked' : 'authentication_failed';
    const transport = t.mock.method(globalThis, 'fetch', async () => Response.json({
      code, message: 'Grant no longer accepted.', meta: { retryable: false },
    }, { status: 401 }));
    const ttl = reason === 'expired' ? 10 : 3600;
    guardian.setSession(new GuardianSession(await WebCryptoSessionKey.generate(), binding.signer.commitment,
      Math.floor(Date.now() / 1000) + ttl, 'device', { onEnded: authority.onGrantEnded }));
    const observer = new AccountObserver(authority, () => guardian.getCanonicalNonce(accountId));
    const beforeRead = signatures(), errors: unknown[] = [];
    await new Promise<void>(resolve => observer.watch({
      onSnapshot: () => assert.fail('A lost grant cannot return a fresh account snapshot.'),
      onError: error => { errors.push(error); resolve(); },
    }));
    await observer.drain();
    await assert.rejects(observer.refresh(), GuardianSessionEndedError);
    assert.deepEqual(errors, [authority.signal.reason]);
    assert.equal(authority.signal.reason.reason, reason);
    assert.equal(transport.mock.callCount(), reason === 'expired' ? 0 : 1);
    assert.equal(signatures(), beforeRead);
    assert.equal(host.signal.aborted, false);
  });
}

test('a passive read blocks Guardian wallet fallback before invoking the signer', async t => {
  const { authority, binding, guardian, signatures } = await connectedSigner();
  t.after(() => binding.close());
  const transport = t.mock.method(globalThis, 'fetch', async () => Response.json({
    account_id: accountId, nonce: 4, commitment: `0x01${'00'.repeat(31)}`,
  }));
  const beforeRead = signatures();
  const observer = new AccountObserver(authority, () => guardian.getCanonicalNonce(accountId));
  await assert.rejects(observer.read(() => guardian.getCanonicalNonce(accountId)), /requires fresh Guardian authorization/);
  assert.equal(transport.mock.callCount(), 0);
  assert.equal(signatures(), beforeRead);
  // The explicitly wallet-authenticated call uses the signer once the passive read has ended.
  assert.equal((await guardian.getCanonicalNonce(accountId)).nonce, 4);
  assert.equal(signatures(), beforeRead + 1);
});

test('a dedicated Guardian approval only signs the reviewed proposal under the active reservation', async t => {
  const { binding, host } = await connectedSigner();
  t.after(() => binding.close());
  const events: string[] = [];
  const operation = new AbortController();
  const authority = createAccountAuthority(Object.assign(binding.signer, {
    signCommitment() { assert.fail('Unexpected bare commitment'); },
    signProposal(request: ProposalToSign) {
      events.push('wallet');
      assert.deepEqual(request, proposal);
      operation.abort();
      return 'late signature';
    },
  }), binding.assertActive, host.signal);
  const sign = async (request = proposal) => authority.signer.signProposal!(request);
  await assert.rejects(sign(), /Review the transaction/);
  await authority.approve(proposal, host.signal, async () => {
    await assert.rejects(async () => authority.signer.signCommitment(proposal.commitment), /reviewed Guardian proposal/);
    for (const field of Object.keys(proposal)) {
      await assert.rejects(sign({ ...proposal, [field]: 'other' }), /review/i);
    }
  });
  assert.equal(events.length, 0);
  await assert.rejects(authority.approve(proposal, operation.signal, sign, async () => { events.push('check'); },
    () => { events.push('handoff'); }), { name: 'AbortError' });
  assert.deepEqual(events, ['check', 'handoff', 'wallet']);
  await assert.rejects(sign(), /Review the transaction/);
});

test('canceling an open transaction prompt drops the late signature and leaves the next review usable', async () => {
  const account = privateKeyToAccount(generatePrivateKey());
  const host = new AbortController();
  let opened!: (signal: AbortSignal) => void;
  let release!: () => void;
  const inWallet = new Promise<AbortSignal>(resolve => { opened = resolve; });
  const waiting = new Promise<void>(resolve => { release = resolve; });
  let handedOff = false;
  const wallet = fromTypedDataSigner({ address: account.address, async signTypedData(data, signal, check) {
    if (data.primaryType === 'MidenTransaction') {
      // The SDK cannot tell whether a custom connector has already opened its wallet.
      assert.ok(handedOff);
      await check?.();
      opened(signal);
      await waiting;
    }
    return account.signTypedData(data);
  } });
  const binding = await connectEvmSigner({ wallet, signal: host.signal });
  const authority = createAccountAuthority(binding.signer, binding.assertActive, binding.signal);
  const id = proposal.commitment;
  const operation = new AbortController();
  let received = 0;
  const approve = async () => { await authority.signer.signCommitment(id); received++; };
  const attempt = authority.approve(proposal, operation.signal, approve, async () => {}, () => { handedOff = true; });
  const prompt = await inWallet;
  operation.abort();
  await assert.rejects(attempt, { name: 'AbortError' });
  assert.equal(prompt.aborted, true);
  release();
  await authority.approve(proposal, host.signal, approve);
  assert.equal(received, 1);
  assert.equal(binding.signal.aborted, false);
  binding.close();
});
