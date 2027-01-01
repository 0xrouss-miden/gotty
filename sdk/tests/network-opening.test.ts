import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { Account, AccountId, AuthSecretKey, MidenClient, RpcClient } from '@miden-sdk/miden-sdk';
import { EcdsaSigner } from '@openzeppelin/miden-multisig-client';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import {
  checkMidenNetwork, connectMiden, fromTypedDataSigner, midenMainnet, midenTestnet, RpcUnavailableError, type MidenNetwork,
} from '@gotty/miden';
import { accountSeed } from '../src/miden/account/open.ts';
import { accountId } from '../src/miden/address.ts';
import { deferred } from './helpers/payment-frame.ts';
import { mockDeployment, mockUndeployed } from './helpers/network.ts';

type Readout = {
  status?: string; version?: string; environment?: string; requestAuth?: number; wrongKey?: boolean; wrongPin?: boolean;
  unreachable?: boolean; wrongGenesis?: boolean; wrongBlock?: boolean; wrongFee?: boolean; wrongProtocolFee?: boolean;
  guardianDown?: boolean; rpcDown?: boolean; wrongGrant?: boolean; lostRegistration?: boolean; refusedRegistration?: boolean;
  syncDown?: boolean; blockDown?: boolean; timeoutResponse?: boolean;
  onPrompt?: (index: number) => void; registeredCommitment?: string; driftAfterPost?: boolean;
  onStatus?: (signal: AbortSignal) => Promise<Response>;
};

/** Real EVM grants, native clients and Guardian wire conversion, with both services confined to the fixture. */
function deploymentFixture(t: TestContext) {
  const signer = privateKeyToAccount(generatePrivateKey());
  const key = new EcdsaSigner(AuthSecretKey.ecdsaWithRNG());
  const other = new EcdsaSigner(AuthSecretKey.ecdsaWithRNG());
  const testnet = { ...midenTestnet, guardianUrl: 'https://test-guardian.invalid', guardianCommitment: key.commitment };
  const mainnet = { ...midenMainnet, guardianUrl: 'https://main-guardian.invalid', guardianCommitment: key.commitment };
  const prompts: string[] = [], grants: string[] = [], writes: string[] = [], stores: string[] = [], privateReads: string[] = [];
  const accounts = new Map<string, { account_id: string; state_json: { data: string }; commitment: string }>();
  const faults: Readout = {};
  const wallet = fromTypedDataSigner({ address: signer.address, async signTypedData(data) {
    prompts.push(data.primaryType);
    faults.onPrompt?.(prompts.length);
    return signer.signTypedData(data);
  } });
  const create = t.mock.method(MidenClient, 'create', async (options: Parameters<typeof MidenClient.create>[0]) => {
    const deployment = options?.rpcUrl === mainnet.rpcUrl ? mainnet : testnet;
    assert.equal(options?.noteTransportUrl, deployment.noteTransportUrl);
    assert.ok(options?.storeName && !stores.includes(options.storeName));
    stores.push(options.storeName);
    const client = await MidenClient.createMock();
    const id = accountId(deployment.tokenId, deployment.network);
    const badId = accountId(testnet.tokenId);
    mockDeployment(t, client, deployment.genesisCommitment);
    t.mock.method(client, 'checkHealth', async () => {
      if (faults.rpcDown) throw new Error('RPC offline');
      return { reachable: !faults.unreachable,
        genesisCommitment: faults.wrongGenesis ? testnet.genesisCommitment : deployment.genesisCommitment };
    });
    if (faults.syncDown) t.mock.method(client, 'syncChain', async () => { throw new Error('RPC sync interrupted'); });
    t.mock.method(client.chain, 'getBlockHeader', async () => ({ blockNum: () => 0,
      commitment: () => ({ toHex: () => faults.wrongBlock ? testnet.genesisCommitment : deployment.genesisCommitment }) }));
    if (faults.blockDown) t.mock.method(client.chain, 'getBlockHeader', async () => { throw new Error('RPC block read interrupted'); });
    t.mock.method(client, 'feeFaucetId', async () => AccountId.fromHex(faults.wrongFee ? badId : id));
    t.mock.method(client, 'protocolConfig', async () => ({ feeFaucetId: () => AccountId.fromHex(faults.wrongProtocolFee ? badId : id) }));
    return client;
  });
  mockUndeployed(t, () => faults.registeredCommitment ?? '0x' + '0'.repeat(64));
  t.mock.method(RpcClient.prototype, 'syncNotes', async () => ({ notes: () => [] }));
  t.mock.method(RpcClient.prototype, 'getAccountDetails', async () => undefined);
  t.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit) => {
    const url = new URL(input);
    assert.ok(url.origin === mainnet.guardianUrl || url.origin === testnet.guardianUrl);
    assert.equal(init.redirect, 'error');
    assert.equal(init.credentials, 'omit');
    assert.equal(init.referrerPolicy, 'no-referrer');
    assert.equal(init.cache, 'no-store');
    const main = url.origin === mainnet.guardianUrl;
    const network = main ? 'cedar' : 'testnet';
    const account = accounts.get(network);
    switch (url.pathname) {
      case '/status':
        if (faults.onStatus) return faults.onStatus(init.signal!);
        if (faults.guardianDown) throw new Error('Guardian offline');
        return Response.json({ status: faults.status ?? 'ok', environment: faults.wrongGrant && privateReads.length ? 'testnet' :
          faults.environment ?? network, version: faults.version ?? (main ? '0.20.0' : '0.22.0'),
          sessions: { request_auth_version: faults.requestAuth ?? 2, max_ttl_seconds: 3600 } });
      case '/pubkey':
        assert.equal(url.searchParams.get('scheme'), 'ecdsa');
        return Response.json({ commitment: faults.wrongPin ? other.commitment : key.commitment,
          pubkey: faults.wrongKey ? other.publicKey : key.publicKey });
      case '/state/lookup':
        privateReads.push(network);
        return Response.json({ accounts: account ? [{ account_id: account.account_id }] : [] });
      case '/configure': {
        const { account_id, initial_state } = JSON.parse(String(init.body));
        assert.equal(initial_state.account_id, account_id);
        assert.equal(account, undefined);
        if (faults.refusedRegistration) {
          writes.push(network);
          return Response.json({ code: 'authentication_replay', message: 'Declined', meta: { retryable: true } }, { status: 401 });
        }
        const stored = Account.deserialize(Uint8Array.from(Buffer.from(initial_state.data, 'base64')));
        assert.equal(stored.id().toString(), account_id);
        accounts.set(network, { account_id, state_json: initial_state, commitment: stored.to_commitment().toHex() });
        writes.push(network);
        if (faults.driftAfterPost) faults.wrongKey = true;
        if (faults.timeoutResponse) return Response.json({ code: 'timeout', message: 'Timeout' }, { status: 408 });
        if (faults.lostRegistration) throw new Error('Configure reply was lost');
        return Response.json({ success: true });
      }
      case '/session': {
        const { grant } = JSON.parse(String(init.body));
        assert.equal(grant.network, network);
        assert.equal(grant.guardian_commitment, key.commitment);
        grants.push(network);
        return Response.json({ request_auth_version: 2, signer_commitment: grant.signer_commitment, expires_at: grant.expires_at });
      }
      case '/state':
        assert.equal(url.searchParams.get('account_id'), account?.account_id);
        return Response.json(account);
      case '/session/logout': return Response.json({ revoked: true });
      default: assert.fail('Unexpected Guardian route');
    }
  });
  const open = (network: MidenNetwork, signal = new AbortController().signal, accountId?: string) =>
    connectMiden({ wallet, network, signal, accountId });
  return { key, mainnet, testnet, faults, open, grants, privateReads, writes, prompts, create, stores };
}

test('Mainnet probes both public services before asking for the EVM identity, selecting or configuring any account', async t => {
  const f = deploymentFixture(t);
  const problems: Readout[] = [
    { guardianDown: true }, { rpcDown: true }, { unreachable: true }, { wrongGenesis: true }, { wrongBlock: true },
    { wrongFee: true }, { wrongProtocolFee: true }, { wrongFee: true, wrongProtocolFee: true }, { wrongKey: true },
    { wrongPin: true }, { status: 'unavailable' }, { version: '0.20.0-rc' }, { requestAuth: 1 }, { environment: 'testnet' },
  ];
  for (const problem of problems) {
    Object.assign(f.faults, problem);
    await assert.rejects(f.open(f.mainnet), JSON.stringify(problem));
    for (const key of Object.keys(problem)) Reflect.deleteProperty(f.faults, key);
  }
  assert.equal(f.create.mock.callCount(), problems.length);
  const result = await checkMidenNetwork(f.mainnet);
  assert.deepEqual(result, { network: 'mainnet', genesisCommitment: midenMainnet.genesisCommitment,
    guardianCommitment: f.key.commitment, tokenId: accountId(midenMainnet.tokenId, 'mainnet'), tokenDecimals: 6 });
  const aborted = AbortSignal.abort();
  await assert.rejects(f.open(f.mainnet, aborted), { name: 'AbortError' });
  assert.equal(f.create.mock.callCount(), problems.length + 1);
  assert.deepEqual([f.prompts, f.privateReads, f.writes, f.grants], [[], [], [], []]);
});

test('only an unavailable RPC is retryable when opening an account', async t => {
  const f = deploymentFixture(t);
  for (const key of ['syncDown', 'blockDown', 'rpcDown', 'unreachable'] as const) {
    f.faults[key] = true;
    await assert.rejects(f.open(f.mainnet), error => error instanceof RpcUnavailableError && error.code === 'rpc_unavailable');
    f.faults[key] = false;
  }
  f.faults.wrongBlock = true;
  await assert.rejects(f.open(f.mainnet), error => error instanceof Error && !(error instanceof RpcUnavailableError) &&
    /Block zero/.test(error.message));
  assert.deepEqual(f.prompts, []);
});

test('an aborted public probe stops an in-flight Guardian request and never opens a wallet', async t => {
  const f = deploymentFixture(t);
  const controller = new AbortController();
  const started = deferred<AbortSignal>();
  f.faults.onStatus = signal => {
    started.resolve(signal);
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  };
  const probing = checkMidenNetwork(f.mainnet, controller.signal);
  const request = await started.promise;
  controller.abort();
  assert.equal(request.aborted, true);
  await assert.rejects(probing, { name: 'AbortError' });
  assert.deepEqual(f.prompts, []);
});

test('one EVM owner and the same Guardian key get distinct accounts, stores, grants and reloads per deployment', async t => {
  const f = deploymentFixture(t);
  const life = new AbortController();
  const test = await f.open(f.testnet, life.signal);
  t.after(() => test.close());
  const main = await f.open(f.mainnet);
  t.after(() => main.close());
  assert.equal(test.recovered, false);
  assert.equal(main.recovered, false);
  assert.equal(test.network, 'testnet');
  assert.equal(main.network, 'mainnet');
  assert.equal(main.genesisCommitment, midenMainnet.genesisCommitment);
  assert.equal(main.tokenDecimals, 6);
  assert.match(main.address, /^mm1/);
  assert.match(test.address, /^mtst1/);
  assert.notEqual(test.id, main.id);
  assert.notEqual(test.tokenId, main.tokenId);
  assert.deepEqual(f.grants, ['testnet', 'cedar']);
  assert.deepEqual(f.writes, f.grants);
  life.abort();
  await test.close();
  assert.equal(test.signal.aborted, true);
  assert.equal(main.signal.aborted, false);
  await main.close();
  await assert.rejects(f.open(f.mainnet, undefined, test.id), /unavailable for this wallet/);
  await assert.rejects(f.open(f.testnet, undefined, main.address), /Testnet address/);
  for (const [config, previous] of [[f.mainnet, main], [f.testnet, test]] as const) {
    const restored = await f.open(config, undefined, previous.address);
    assert.equal(restored.recovered, true);
    assert.equal(restored.id, previous.id);
    assert.equal(restored.address, previous.address);
    await restored.close();
  }
  assert.deepEqual(f.grants, ['testnet', 'cedar', 'cedar', 'testnet']);
  assert.equal(f.writes.length, 2);
  assert.ok(!f.prompts.includes('MidenTransaction'));
});

test('a service change or refusal at an opening prompt stops before the next private request', async t => {
  for (const step of ['lookup', 'refuse', 'configure', 'rpc', 'deploy', 'lost', 'grant'] as const) {
    await t.test(step, async t => {
      const f = deploymentFixture(t);
      f.faults.onPrompt = index => {
        if (index === 2 && step === 'lookup') f.faults.wrongKey = true;
        if (index === 3 && step === 'refuse') throw Object.assign(new Error('Declined'), { code: 4001 });
        if (index === 3 && step === 'configure') f.faults.wrongKey = true;
        if (index === 3 && step === 'rpc') f.faults.wrongGenesis = true;
        if (index === 3 && step === 'deploy') f.faults.registeredCommitment = '0x' + '11'.repeat(32);
        if (index === 4 && step === 'grant') f.faults.wrongKey = true;
      };
      if (step === 'lost') Object.assign(f.faults, { driftAfterPost: true, lostRegistration: true });
      await assert.rejects(f.open(f.mainnet));
      assert.equal(f.prompts.length, step === 'lookup' ? 2 : step === 'grant' ? 4 : 3);
      assert.deepEqual(f.privateReads, step === 'lookup' ? [] : ['cedar']);
      assert.deepEqual(f.writes, step === 'lost' || step === 'grant' ? ['cedar'] : []);
      assert.deepEqual(f.grants, []);
    });
  }
});

test('a deployed account cannot be recreated or recovered from stale Guardian state at nonce zero', async t => {
  const f = deploymentFixture(t);
  const deployed = '0x' + '22'.repeat(32);
  f.faults.registeredCommitment = deployed;
  await assert.rejects(f.open(f.mainnet), { code: 'account_state_changed' });
  assert.deepEqual(f.writes, []);
  assert.equal(f.prompts.length, 2);
  f.faults.registeredCommitment = undefined;
  const session = await f.open(f.mainnet);
  await session.close();
  f.faults.registeredCommitment = deployed;
  await assert.rejects(f.open(f.mainnet), { code: 'account_state_changed' });
  assert.deepEqual(f.writes, ['cedar']);
});

test('a registration timeout can be resolved by a signed lookup without reposting state', async t => {
  const f = deploymentFixture(t);
  f.faults.timeoutResponse = true;
  const opened = await f.open(f.mainnet);
  await opened.close();
  assert.equal(opened.recovered, true);
  assert.deepEqual(f.writes, ['cedar']);
  assert.deepEqual(f.privateReads, ['cedar', 'cedar']);
});

test('a lost configure response triggers a fresh lookup and an incompatible session grant never gets signed', async t => {
  const f = deploymentFixture(t);
  f.faults.lostRegistration = true;
  const opened = await f.open(f.mainnet);
  await opened.close();
  assert.equal(opened.recovered, true);
  assert.deepEqual(f.privateReads, ['cedar', 'cedar']);
  f.faults.wrongGrant = true;
  f.privateReads.length = 0;
  await assert.rejects(f.open(f.mainnet));
  assert.deepEqual(f.writes, ['cedar']);
  assert.deepEqual(f.grants, ['cedar']);
  assert.equal(f.prompts.filter(value => value === 'GuardianSession').length, 1);
});

test('a refused registration cannot ask for another registration signature or silently create an account', async t => {
  const f = deploymentFixture(t);
  f.faults.refusedRegistration = true;
  await assert.rejects(f.open(f.mainnet), /Check the existing Guardian registration/);
  assert.deepEqual(f.writes, ['cedar']);
  assert.deepEqual(f.privateReads, ['cedar']);
  assert.equal(f.prompts.length, 3); // discovery, lookup, configure
  assert.deepEqual(f.grants, []);
});

test('the byte-for-byte legacy creation seed is unchanged and the Mainnet seed binds the genesis', async () => {
  const owner = '0x' + '1'.repeat(64);
  const expected = new TextEncoder().encode('gotty:testnet:v1:' + owner + ':' + midenTestnet.guardianCommitment);
  assert.deepEqual(await accountSeed(midenTestnet, owner), new Uint8Array(await crypto.subtle.digest('SHA-256', expected)));
  const main = await accountSeed(midenMainnet, owner);
  assert.notDeepEqual(main, await accountSeed({ ...midenMainnet, genesisCommitment: midenTestnet.genesisCommitment }, owner));
  assert.notDeepEqual(main, await accountSeed({ ...midenTestnet, guardianCommitment: midenMainnet.guardianCommitment }, owner));
});
