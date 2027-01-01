import assert from 'node:assert/strict';
import { test } from 'node:test';
import { IDBFactory } from 'fake-indexeddb';
import { connectMiden as connectPackaged } from '@gotty/miden';
import { MidenPilotWallet } from '@gotty/miden/miden';
import { privateKeyToAccount, generatePrivateKey } from 'viem/accounts';
import { AccountId, Address, MidenClient } from '@miden-sdk/miden-sdk';
import { GuardianHttpError } from '@openzeppelin/guardian-client';
import { AccountInspector, MultisigClient, type Multisig, type SessionKeyStore, type StoredSessionKey } from '@openzeppelin/miden-multisig-client';
import { connectMiden } from '../src/index.ts';
import { bindEvmWallet, fromEip1193, fromTypedDataSigner } from '../src/evm.ts';
import { browserReconnection, grantStore, type Reconnection } from '../src/evm/reconnect.ts';
import { mockUndeployed } from './helpers/network.ts';
import { openAccount } from '../src/miden/account/open.ts';
import { createAccountAuthority } from '../src/miden/guardian/authority.ts';
import { midenMainnet, midenTestnet, type MidenNetwork } from '../src/miden/network.ts';

function storage(): Storage {
  const values = new Map<string, string>();
  return {
    get length() { return values.size; },
    getItem: key => values.get(key) ?? null, setItem: (key, value) => { values.set(key, value); },
    removeItem: key => { values.delete(key); }, clear: () => values.clear(), key: i => [...values.keys()][i] ?? null,
  };
}

function database() {
  const records = new Map<string, StoredSessionKey>();
  const db: SessionKeyStore = {
    async load(id) { return records.get(id) ?? null; },
    async save(record) { records.set(record.id, record); },
    async remove(id, key) { if (records.get(id)?.publicKey === key) records.delete(id); },
  };
  return { db, records };
}

const id = '0x9e7fe3f8af2284c129917616534fdf';
const otherId = '0xb9ed5b35ce20a1016f70b64e54aad7';
const guardianCommitment = midenTestnet.guardianCommitment;

async function fixture() {
  const account = privateKeyToAccount(generatePrivateKey());
  const calls: string[] = [];
  const wallet = fromTypedDataSigner({ address: account.address, async signTypedData(data) {
    calls.push(data.primaryType);
    return account.signTypedData(data);
  } });
  const first = await bindEvmWallet(wallet, new AbortController().signal);
  const hint = { accountId: id, publicKey: first.signer.publicKey };
  first.close();
  assert.deepEqual(calls.splice(0), ['GuardianKeyDiscovery']);
  const { db, records } = database();
  const tab = storage();
  const client = {
    syncChain: async () => ({ free() {} }),
    chain: { getBlockHeader: async () => ({ blockNum: () => 0, commitment: () => ({ toHex: () => midenTestnet.genesisCommitment }) }) },
    checkHealth: async () => ({ reachable: true, genesisCommitment: midenTestnet.genesisCommitment }),
    protocolConfig: async () => ({ feeFaucetId: () => Address.fromBech32(midenTestnet.tokenId).accountId() }),
    feeFaucetId: async () => Address.fromBech32(midenTestnet.tokenId).accountId(),
  } as unknown as MidenClient;
  let forgotten = 0;
  async function connect(login = 'login', currentTab = tab) {
    const host = new AbortController();
    const binding = await bindEvmWallet(wallet, host.signal, hint.publicKey);
    const authority = createAccountAuthority(binding.signer, binding.assertActive, binding.signal);
    const multisigs = new MultisigClient(client, { guardianEndpoint: 'https://guardian.invalid', midenRpcEndpoint: 'https://node.invalid' });
    const guardian = multisigs.guardianClient;
    guardian.getStatus = async () => ({ status: 'ok', environment: 'testnet', version: '0.22.0',
      sessions: { requestAuthVersion: 2, maxTtlSeconds: 3600 } } as Awaited<ReturnType<typeof guardian.getStatus>>);
    guardian.getPubkey = async () => ({ commitment: guardianCommitment, pubkey: '0x02d2190fce12065f8e0d4933cd84687e68a644a5e5d39e497a65b7b1a769f5c11e' } as Awaited<ReturnType<typeof guardian.getPubkey>>);
    guardian.createSession = async () => ({
      signerCommitment: binding.signer.commitment, requestAuthVersion: 2, expiresAt: new Date(Date.now() + 3600000).toISOString(),
    });
    guardian.lookupAccountByKeyCommitment = async () => { throw Error('unexpected lookup'); };
    const policy = { accountId: id, guardianScheme: 'ecdsa', account: { id: () => AccountId.fromHex(id), nonce: () => ({ asInt: () => 1n }) }, guardianCommitment,
      threshold: 1, signers: [{ scheme: 'ecdsa', commitment: binding.signer.commitment }] };
    multisigs.load = async selected => {
      assert.equal(selected, id);
      assert.ok(guardian.getSession());
      return policy as unknown as Multisig;
    };
    const reconnect: Reconnection = { hint, store: grantStore(db, currentTab, 'profile', login, binding.signal),
      remember() { assert.fail(); }, forget() { forgotten++; } };
    const open = (accountId?: string) => openAccount(client, multisigs, authority, midenTestnet, { accountId }, () => {}, reconnect);
    return { open, host, authority, guardian, policy, multisigs, client };
  }
  return { connect, calls, records, account, tab, hint, forgotten: () => forgotten };
}

test('choosing B after remembering A invalidates the shortcut and restores the chooser on reload', async t => {
  const f = await fixture();
  const { client, guardian, authority, multisigs, policy } = await f.connect();
  let hint: typeof f.hint | undefined = f.hint;
  const ids = [id, otherId];
  const lookup = t.mock.method(guardian, 'lookupAccountByKeyCommitment', async () => ({ accounts: ids.map(accountId => ({ accountId })) }));
  t.mock.method(guardian, 'getState', async () => ({ stateJson: { data: 'fixture' } }));
  t.mock.method(AccountInspector, 'fromBase64', () => ({ ...policy, guardianScheme: 'ecdsa', numSigners: 1 }));
  t.mock.method(multisigs, 'load', async (accountId: string) => ({ ...policy, accountId, account: { ...policy.account, id: () => AccountId.fromHex(accountId) } }));
  const choose = t.mock.fn((choices: readonly string[]) => { assert.deepEqual(choices, ids); return otherId; });
  const open = (accountId?: string) => openAccount(client, multisigs, authority, midenTestnet,
    { accountId, selectAccount: choose }, () => {}, {
      hint, forget() { hint = undefined; }, remember() { assert.fail('A multi-account selection cannot be remembered'); },
    });
  assert.equal((await open(otherId)).account.accountId, otherId);
  assert.equal(hint, undefined);
  assert.equal(choose.mock.callCount(), 0);
  assert.equal((await open()).account.accountId, otherId);
  assert.equal(lookup.mock.callCount(), 2);
  assert.equal(choose.mock.callCount(), 1);
});

test('a concurrent registration uses the latest Guardian lookup to choose and remember accounts', async t => {
  const f = await fixture();
  mockUndeployed(t);
  for (const ids of [[id, otherId], [id, id]]) {
    const { client, guardian, authority, multisigs, policy } = await f.connect();
    let first = true;
    t.mock.method(guardian, 'lookupAccountByKeyCommitment', async () => {
      const accounts = first ? [] : ids.map(accountId => ({ accountId }));
      first = false;
      return { accounts };
    });
    t.mock.method(globalThis, 'fetch', async () => Response.json({ code: 'already_registered' }, { status: 409 }));
    t.mock.method(multisigs, 'create', async () => ({ ...policy,
      account: { ...policy.account, nonce: () => ({ asInt: () => 0n }) },
      async registerOnGuardian() {
        await guardian.configure({ accountId: id, auth: { MidenEcdsa: { cosigner_commitments: [authority.signer.commitment] } },
          initialState: { accountId: id, data: 'fixture' } });
      },
    }));
    t.mock.method(guardian, 'getState', async () => ({ stateJson: { data: 'fixture' } }));
    t.mock.method(AccountInspector, 'fromBase64', () => ({ ...policy, guardianScheme: 'ecdsa', numSigners: 1 }));
    t.mock.method(multisigs, 'load', async (accountId: string) => ({ ...policy, accountId, account: { ...policy.account, id: () => AccountId.fromHex(accountId) } }));
    const selectAccount = t.mock.fn((choices: readonly string[]) => { assert.deepEqual(choices, ids); return otherId; });
    const forget = t.mock.fn(), remember = t.mock.fn();
    const result = await openAccount(client, multisigs, authority, midenTestnet, { selectAccount }, () => {}, { forget, remember });
    const multiple = ids.includes(otherId);
    assert.equal(result.recovered, true);
    assert.equal(result.account.accountId, multiple ? otherId : id);
    assert.equal(selectAccount.mock.callCount(), multiple ? 1 : 0);
    assert.equal(forget.mock.callCount(), multiple ? 1 : 0);
    assert.equal(remember.mock.callCount(), multiple ? 0 : 1);
    assert.deepEqual(result.remembered, multiple ? undefined : f.hint);
  }
});

test('a fresh lookup checks the chosen ID, native account and grant before remembering anything', async t => {
  const f = await fixture();
  for (const change of [{ accountId: otherId }, { account: { id: () => AccountId.fromHex(otherId) } },
    { guardianCommitment: '0x' + '02'.repeat(32) }, { threshold: 2 }]) {
    const { client, guardian, authority, multisigs, policy } = await f.connect();
    t.mock.method(guardian, 'lookupAccountByKeyCommitment', async () => ({
      accounts: [{ accountId: id.toUpperCase() }, { accountId: id }],
    }));
    Object.assign(policy, change);
    const remember = t.mock.fn();
    await assert.rejects(openAccount(client, multisigs, authority, midenTestnet, { accountId: id },
      () => {}, { remember, forget() {} }), /does not match|different signing policy/);
    assert.equal(remember.mock.callCount(), 0);
  }
});

test('multiple spellings of one account neither force a chooser nor suppress its hint', async t => {
  const f = await fixture();
  const { client, guardian, authority, multisigs } = await f.connect();
  t.mock.method(guardian, 'lookupAccountByKeyCommitment', async () => ({ accounts: [{ accountId: id.toUpperCase() }, { accountId: id }] }));
  const read = t.mock.method(guardian, 'getState', async () => assert.fail('Unexpected second account'));
  const result = await openAccount(client, multisigs, authority, midenTestnet, {}, () => {},
    { remember(hint) { assert.deepEqual(hint, f.hint); }, forget() { assert.fail('Only one account'); } });
  assert.deepEqual(result.remembered, f.hint);
  assert.equal(read.mock.callCount(), 0);
});

test('multi-account discovery invalidates concurrent first-use hints in either order', async t => {
  const f = await fixture();
  const localStorage = storage();
  Object.defineProperty(globalThis, 'window', { value: { localStorage }, configurable: true });
  t.after(() => { Reflect.deleteProperty(globalThis, 'window'); });
  for (const order of ['remember first', 'forget first', 'forget during write']) {
    const open = async () => (await browserReconnection({ profile: order }, midenTestnet, f.account.address, new AbortController().signal))!;
    const [single, multiple] = await Promise.all([open(), open()]);
    assert.equal(single.hint, undefined);
    assert.equal(multiple.hint, undefined);
    if (order === 'forget first') multiple.forget();
    if (order === 'forget during write') {
      const save = localStorage.setItem;
      localStorage.setItem = (key, value) => {
        localStorage.setItem = save;
        multiple.forget();
        save(key, value);
      };
    }
    single.remember(f.hint);
    if (order === 'remember first') multiple.forget();
    const fresh = await open();
    assert.equal(fresh.hint, undefined, order);
    fresh.remember(f.hint);
    single.remember({ ...f.hint, accountId: otherId });
    assert.equal((await open()).hint?.accountId, id, order);
  }
});

test('a remembered account cannot reopen on a stale undeployed snapshot', async t => {
  const f = await fixture();
  const { open, policy } = await f.connect();
  let deployed = true;
  mockUndeployed(t, () => '0x' + (deployed ? '11' : '00').repeat(32));
  Object.assign(policy.account, { nonce: () => ({ asInt: () => 0n }), to_commitment: () => ({ toHex: () => '0x' + '22'.repeat(32) }) });
  await assert.rejects(open(), { code: 'account_state_changed' });
  assert.equal(f.forgotten(), 0);
  deployed = false;
  assert.equal((await open()).recovered, true);
});

test('only a registration covered by the new grant can create a reconnect hint', async t => {
  mockUndeployed(t);
  const f = await fixture();
  for (const matches of [false, true]) {
    const { client, guardian, authority, multisigs, policy } = await f.connect();
    t.mock.method(guardian, 'lookupAccountByKeyCommitment', async () => ({ accounts: [] }));
    const registerOnGuardian = t.mock.fn(async () => {});
    t.mock.method(multisigs, 'create', async () => ({
      ...policy, account: { ...policy.account, nonce: () => ({ asInt: () => 0n }) }, registerOnGuardian, guardianCommitment: matches ? guardianCommitment : '0x' + '02'.repeat(32),
    }));
    const remember = t.mock.fn();
    const opening = openAccount(client, multisigs, authority, midenTestnet, {}, () => {}, { remember, forget() {} });
    if (matches) {
      assert.equal((await opening).recovered, false);
      assert.deepEqual(remember.mock.calls[0].arguments, [f.hint]);
    } else await assert.rejects(opening, /does not match/);
    assert.equal(registerOnGuardian.mock.callCount(), Number(matches));
    assert.equal(remember.mock.callCount(), Number(matches));
  }
});

test('grant persistence discards an interrupted save or damaged key without removing a replacement', async () => {
  const f = await fixture();
  await (await f.connect()).open();
  const [record] = f.records.values();
  const { db, records } = database();
  const tab = storage(), host = new AbortController();
  const store = grantStore(db, tab, 'profile', 'login', host.signal);
  const input = { ...record, id: 'grant' };
  await store.save(input);
  const stored = records.get('profile:grant')!;
  records.set(stored.id, { ...stored, expiresAt: NaN });
  assert.equal(await store.load(input.id), null);
  assert.equal(records.size, 0);
  assert.equal(tab.length, 0);

  const saving = store.save(input);
  host.abort();
  records.set(stored.id, { ...stored, publicKey: 'replacement' });
  await saving;
  assert.equal(records.get(stored.id)?.publicKey, 'replacement');
  assert.equal(tab.length, 0);
  assert.equal(await store.load(input.id), null);
  await store.save(input);
  assert.equal(records.get(stored.id)?.publicKey, 'replacement');
});

test('blocked storage never leaves a resumable grant or contacts the wallet for invalid preferences', async t => {
  const f = await fixture();
  await (await f.connect()).open();
  const [record] = f.records.values();
  const { db, records } = database();
  const tab = storage(), signal = new AbortController().signal;
  tab.setItem = () => { throw new Error('Storage disabled'); };
  const store = grantStore(db, tab, 'profile', 'login', signal);
  await store.save(record);
  assert.equal(records.size, 0);
  assert.equal(await store.load(record.id), null);

  const request = t.mock.fn(async () => assert.fail('Unexpected prompt'));
  const wallet = fromEip1193({ provider: { request }, address: f.account.address });
  for (const reconnect of [{ profile: ' ' }, { profile: 'current', session: '' }]) {
    await assert.rejects(connectMiden({ wallet, signal, reconnect }), /stable profile/);
  }
  assert.equal(request.mock.callCount(), 0);
});

test('a known account survives a transient load failure but is forgotten after a definite identity failure', async () => {
  const f = await fixture();
  const { open, multisigs } = await f.connect();
  const load = multisigs.load;
  for (const [status, code, forgotten] of [[503, 'data_unavailable', 0], [404, 'account_not_found', 1]] as const) {
    const failure = new GuardianHttpError(status, 'Unavailable', JSON.stringify({ code, message: 'unavailable', meta: { retryable: status === 503 } }));
    multisigs.load = async () => { throw failure; };
    await assert.rejects(open(), error => error === failure);
    assert.equal(f.forgotten(), forgotten);
    if (!forgotten) {
      multisigs.load = load;
      assert.equal((await open()).account.accountId, id);
    }
  }
});

test('canceling from opening progress starts no new service calls', async t => {
  const f = await fixture();
  for (const stage of ['guardian', 'recovery'] as const) {
    const { host, guardian, client, authority, multisigs } = await f.connect();
    const status = t.mock.method(guardian, 'getStatus');
    const sync = t.mock.method(client, 'syncChain');
    const start = t.mock.method(multisigs, 'startSession');
    await assert.rejects(openAccount(client, multisigs, authority, midenTestnet, {}, next => {
      if (next === stage) host.abort();
    }, { hint: f.hint, forget() {}, remember() {} }), { name: 'AbortError' });
    assert.equal(start.mock.callCount(), 0);
    assert.equal(sync.mock.callCount(), stage === 'guardian' ? 0 : 1);
    assert.equal(status.mock.callCount(), sync.mock.callCount());
  }
});

test('reconnect needs one grant, reload needs none, and a closed or expired grant is not reused', async () => {
  const f = await fixture();
  const original = await f.connect();
  assert.equal((await original.open()).recovered, true);
  assert.deepEqual(f.calls.splice(0), ['GuardianSession']);
  const [stored] = f.records.values();
  assert.equal(stored.privateKey.extractable, false);
  const reload = await f.connect();
  assert.equal((await reload.open()).account.accountId, id);
  assert.deepEqual(f.calls, []);
  await assert.rejects(async () => reload.authority.signer.signCommitment('0x01'), /Review the transaction/);
  assert.deepEqual(f.calls, []);
  stored.expiresAt = Math.floor(Date.now() / 1000) + 10;
  const renewed = await f.connect();
  await renewed.open();
  assert.deepEqual(f.calls.splice(0), ['GuardianSession']);
  original.host.abort();
  assert.equal(f.records.size, 1, 'closing an old session cannot delete a replacement');
  renewed.host.abort();
  assert.equal(f.tab.length, 0);
  assert.equal(f.records.size, 0);
  await (await f.connect()).open();
  assert.deepEqual(f.calls, ['GuardianSession']);
});

test('another tab or login needs a new grant, a revoked session cannot silently fall back to the wallet', async () => {
  const f = await fixture();
  await (await f.connect()).open();
  await (await f.connect('login', storage())).open();
  await (await f.connect('different')).open();
  assert.deepEqual(f.calls.splice(0), Array(3).fill('GuardianSession'));
  const current = await f.connect('different');
  current.multisigs.load = async () => {
    current.guardian.getSession()!.onEnded?.('revoked');
    await current.authority.signer.signLookupMessage!(current.authority.signer.commitment, Date.now());
    throw Error('unexpected fallback');
  };
  await assert.rejects(current.open());
  assert.equal(current.authority.signal.aborted, true);
  assert.deepEqual(f.calls, []);
  assert.equal(f.tab.length, 0);
});

test('a remembered ID never overrides explicit selection, signer policy, Guardian or loaded identity', async () => {
  const f = await fixture();
  await assert.rejects((await f.connect()).open(otherId), /unexpected lookup/);
  for (const change of [{ threshold: 2 }, { guardianCommitment: '0xdead' }, { account: { id: () => AccountId.fromHex(otherId) } },
    { signers: [{ scheme: 'ecdsa', commitment: '0xdead' }] }]) {
    const { policy, open } = await f.connect();
    Object.assign(policy, change);
    await assert.rejects(open(), /does not match/);
  }
  assert.equal(f.forgotten(), 4);
});

test('remembered public keys cannot replace the selected EVM identity or provider authorization', async () => {
  const f = await fixture();
  const other = privateKeyToAccount(generatePrivateKey());
  for (const [address, addresses] of [[other.address, [other.address]], [f.account.address, []]] as const) {
    const wallet = fromEip1193({ address, provider: { async request({ method }) {
      assert.equal(method, 'eth_accounts');
      return addresses;
    } } });
    await assert.rejects(bindEvmWallet(wallet, new AbortController().signal, f.hint.publicKey), /does not match|changed or disconnected/);
  }
});

test('public hints are isolated by user, address and endpoints and tolerate unavailable storage', async t => {
  const f = await fixture();
  const localStorage = storage();
  const win = { localStorage };
  Object.defineProperty(globalThis, 'window', { value: win, configurable: true });
  t.after(() => { Reflect.deleteProperty(globalThis, 'window'); });
  const open = (profile = 'current', address: string = f.account.address, network: MidenNetwork = midenTestnet) =>
    browserReconnection({ profile }, network, address, new AbortController().signal);
  (await open())!.remember(f.hint);
  assert.deepEqual((await open())!.hint, { ...f.hint, notes: undefined });
  const notes = { from: 0, to: 100, open: ['0x' + '01'.repeat(32)], scripts: 'known' };
  (await open())!.remember({ ...f.hint, notes });
  assert.deepEqual((await open())!.hint, { ...f.hint, notes });
  assert.equal((await open('other'))!.hint, undefined);
  assert.equal((await open('current', privateKeyToAccount(generatePrivateKey()).address))!.hint, undefined);
  assert.equal((await open('current', undefined, { ...midenTestnet, guardianUrl: 'https://other.invalid' }))!.hint, undefined);
  const previous = await open();
  const selecting = await open();
  previous!.remember({ ...f.hint, notes: { ...notes, to: 110 } });
  selecting!.forget();
  previous!.remember({ ...f.hint, notes });
  assert.equal((await open())!.hint, undefined, 'an earlier search cannot restore a stale account selection');
  (await open())!.remember(f.hint);
  const connect = (request: () => Promise<unknown>) => connectMiden({
    wallet: fromEip1193({ address: f.account.address, provider: { request } }),
    signal: new AbortController().signal, reconnect: { profile: 'current' },
  });
  await assert.rejects(connect(async () => { throw new Error('Try later'); }), /Try later/);
  assert.equal((await open())!.hint?.accountId, id);
  (await open())!.remember((await fixture()).hint);
  await assert.rejects(connect(async () => [f.account.address]), /does not match/);
  assert.equal((await open())!.hint, undefined);
  (await open())!.remember(f.hint);
  localStorage.setItem(localStorage.key(0)!, '{');
  assert.equal((await open())!.hint, undefined);
  Object.defineProperty(win, 'localStorage', { get() { throw Error('disabled'); } });
  assert.equal(await open(), undefined);
});

test('logout while a login grant is loading retires only that grant, even if a newer one arrives first', async () => {
  const f = await fixture();
  await (await f.connect()).open();
  const [record] = f.records.values();
  for (const replace of [false, true]) {
    const { db, records } = database();
    const tab = storage(), host = new AbortController();
    const current = grantStore(db, tab, 'profile', 'login', host.signal);
    await grantStore(db, tab, 'profile', 'login', new AbortController().signal).save(record);
    let resolve!: (value: StoredSessionKey) => void;
    db.load = () => new Promise(done => { resolve = done; });
    const [original] = records.values();
    const pending = current.load(record.id);
    host.abort();
    if (replace) await grantStore(db, tab, 'profile', 'new login', new AbortController().signal)
      .save({ ...record, publicKey: 'replacement' });
    resolve(original);
    assert.equal(await pending, null);
    assert.equal(tab.length, Number(replace));
    assert.equal(records.size, Number(replace));
    if (replace) assert.equal(records.get(original.id)?.publicKey, 'replacement');
  }
});

test('a failed storage read cannot revive an invalidated legacy hint or overwrite a newer selection', async t => {
  const f = await fixture();
  const localStorage = storage(), get = localStorage.getItem;
  Object.defineProperty(globalThis, 'window', { value: { localStorage }, configurable: true });
  t.after(() => { Reflect.deleteProperty(globalThis, 'window'); });
  const open = async () => browserReconnection({ profile: 'current' }, midenTestnet, f.account.address, new AbortController().signal);
  const old = await open();
  (await open())!.remember({ ...f.hint, accountId: otherId });
  const key = localStorage.key(0)!;
  const blocked = () => { throw new DOMException('Storage disabled', 'SecurityError'); };
  localStorage.getItem = name => name === key ? blocked() : get(name);
  old!.remember(f.hint);
  localStorage.getItem = get;
  assert.equal((await open())?.hint?.accountId, otherId);
  (await open())!.forget('multiple');
  localStorage.setItem(key, JSON.stringify(f.hint));
  assert.equal((await open())?.hint, undefined);
  localStorage.getItem = name => name === key ? get(name) : blocked();
  assert.equal((await open())?.hint, undefined);
  localStorage.getItem = get;
  localStorage.removeItem(key + ':generation');
  assert.equal((await open())?.hint?.accountId, id, 'legacy records with a known absent generation remain usable');
});

test('an adapter replaced while reconnect preferences load cannot receive a discovery prompt', async t => {
  const f = await fixture();
  const address = f.account.address;
  for (const change of ['address', 'provider', 'callback']) {
    const request = t.mock.fn(async () => { throw new Error('Unexpected request'); });
    const wallet = change === 'callback' ? fromTypedDataSigner({ address, signTypedData: request })
      : fromEip1193({ address, provider: { request } });
    const pending = connectMiden({ wallet, signal: new AbortController().signal, reconnect: { profile: 'login' } });
    if (change === 'address') Object.assign(wallet, { address: privateKeyToAccount(generatePrivateKey()).address });
    if (change === 'provider') Object.assign(wallet, { provider: { request } });
    if (change === 'callback') Object.assign(wallet, { signTypedData: request });
    await assert.rejects(pending, { name: 'AbortError' });
    assert.equal(request.mock.callCount(), 0);
  }
});

test('a packaged reload uses the existing non-exportable grant and clears its marker if opening fails', async t => {
  const f = await fixture();
  await (await f.connect()).open();
  const [record] = f.records.values();
  const sessionStorage = storage();
  Object.defineProperty(globalThis, 'window', { value: { localStorage: storage(), sessionStorage }, configurable: true });
  globalThis.indexedDB = new IDBFactory();
  t.after(() => { Reflect.deleteProperty(globalThis, 'window'); Reflect.deleteProperty(globalThis, 'indexedDB'); });
  const reconnect = { profile: 'fixture', session: 'host login' };
  const address = f.account.address;
  const writer = await browserReconnection(reconnect, midenTestnet, address, new AbortController().signal);
  writer!.remember(f.hint);
  await writer!.store!.save(record);
  const stop = new Error('Stop before contacting the account services');
  const open = t.mock.method(MidenPilotWallet, 'open', async (...args: unknown[]) => {
    const { reconnect: reader } = args[4] as { reconnect: Reconnection };
    assert.equal(reader.hint?.accountId, id);
    const restored = await reader.store!.load(record.id);
    assert.equal(restored?.privateKey.extractable, false);
    assert.ok(restored?.publicKey === record.publicKey);
    throw stop;
  });
  const request = t.mock.fn(async ({ method }: { method: string }) => {
    assert.equal(method, 'eth_accounts');
    return [address];
  });
  await assert.rejects(connectPackaged({ wallet: fromEip1193({ address, provider: { request } }),
    signal: new AbortController().signal, reconnect }), error => error === stop);
  assert.equal(open.mock.callCount(), 1);
  assert.equal(request.mock.callCount(), 1);
  assert.equal(sessionStorage.length, 0);
  assert.equal(await writer!.store!.load(record.id), null);
});

for (const stage of ['opening', 'forgetting', 'forgetting the generation']) {
  test('multiple accounts invalidate a known generation even when a read fails while ' + stage, async t => {
    const f = await fixture();
    const localStorage = storage(), get = localStorage.getItem;
    Object.defineProperty(globalThis, 'window', { value: { localStorage }, configurable: true });
    t.after(() => { Reflect.deleteProperty(globalThis, 'window'); });
    const open = () => browserReconnection({ profile: 'current' }, midenTestnet, f.account.address, new AbortController().signal);
    (await open())!.remember(f.hint);
    const key = localStorage.key(0)! + (stage === 'forgetting the generation' ? ':generation' : '');
    let blocked = stage === 'opening';
    localStorage.getItem = name => {
      if (blocked && name === key) throw new DOMException('Storage disabled', 'SecurityError');
      return get(name);
    };
    const current = await open();
    blocked = stage !== 'opening';
    current?.forget('multiple');
    localStorage.getItem = get;
    assert.equal((await open())?.hint, undefined);
  });
}

test('a generation read failure permits only invalidating the same hint after multiple accounts are found', async t => {
  const f = await fixture();
  const localStorage = storage(), get = localStorage.getItem;
  Object.defineProperty(globalThis, 'window', { value: { localStorage }, configurable: true });
  t.after(() => { Reflect.deleteProperty(globalThis, 'window'); });
  const reconnect = { profile: 'current', session: 'login' };
  const open = () => browserReconnection(reconnect, midenTestnet, f.account.address, new AbortController().signal);
  let blocked = false;
  localStorage.getItem = name => {
    if (blocked && name.endsWith(':generation')) throw new DOMException('Storage disabled', 'SecurityError');
    return get(name);
  };
  (await open())!.remember(f.hint);
  blocked = true;
  const stale = await open();
  assert.equal(stale?.hint, undefined);
  assert.equal(stale?.store, undefined);
  blocked = false;
  (await open())!.remember({ ...f.hint, accountId: otherId });
  stale?.forget('multiple');
  assert.equal((await open())?.hint?.accountId, otherId);

  let recovered = false;
  const stop = new Error('Stopped after account selection');
  const mock = t.mock.method(MidenPilotWallet, 'open', async (...args: unknown[]) => {
    const { reconnect: reader } = args[4] as { reconnect?: Reconnection };
    assert.equal(reader?.hint, undefined);
    assert.equal(reader?.store, undefined);
    blocked = !recovered;
    reader?.forget('multiple');
    blocked = false;
    throw stop;
  });
  const wallet = fromTypedDataSigner({ address: f.account.address, signTypedData: f.account.signTypedData });
  for (recovered of [true, false]) {
    (await open())!.remember(f.hint);
    blocked = true;
    await assert.rejects(connectPackaged({ wallet, signal: new AbortController().signal, reconnect }), error => error === stop);
    assert.equal((await open())?.hint, undefined);
  }
  assert.equal(mock.mock.callCount(), 2);
});

test('updating the note search in another tab cannot keep a stale account selection after multiple matches', async t => {
  const f = await fixture();
  const localStorage = storage(), get = localStorage.getItem;
  Object.defineProperty(globalThis, 'window', { value: { localStorage }, configurable: true });
  t.after(() => { Reflect.deleteProperty(globalThis, 'window'); });
  let blocked = false;
  localStorage.getItem = name => {
    if (blocked && name.endsWith(':generation')) throw new DOMException('Storage disabled', 'SecurityError');
    return get(name);
  };
  for (const stage of ['opening', 'forgetting', 'both']) {
    const open = async () => (await browserReconnection({ profile: stage }, midenTestnet, f.account.address, new AbortController().signal))!;
    (await open()).remember(f.hint);
    const writer = await open();
    blocked = stage !== 'forgetting';
    const selecting = await open();
    blocked = false;
    writer.remember({ ...f.hint, notes: { to: 110 } });
    assert.equal((await open()).hint?.notes?.to, 110);
    blocked = stage !== 'opening';
    selecting.forget('multiple');
    blocked = false;
    assert.equal((await open()).hint, undefined, stage);

    // Re-selecting the very same account in a new generation makes it a different choice.
    (await open()).remember(f.hint);
    const next = await open();
    next.forget('multiple');
    (await open()).remember({ ...f.hint, notes: { to: 111 } });
    blocked = true;
    selecting.forget('multiple');
    blocked = false;
    assert.equal((await open()).hint?.notes?.to, 111);
  }
});

for (const seeded of [false, true]) {
  test('a generation read failure during invalidation stops a pending ' + (seeded ? 'notes refresh' : 'first selection'), async t => {
    const f = await fixture();
    const localStorage = storage(), get = localStorage.getItem, save = localStorage.setItem;
    Object.defineProperty(globalThis, 'window', { value: { localStorage }, configurable: true });
    t.after(() => { Reflect.deleteProperty(globalThis, 'window'); });
    const open = async () => (await browserReconnection({ profile: 'current' }, midenTestnet, f.account.address, new AbortController().signal))!;
    for (const stage of ['before', 'during', 'after']) {
      if (seeded) (await open()).remember(f.hint);
      const writer = await open(), selecting = await open();
      const invalidate = () => {
        localStorage.getItem = key => {
          if (key.endsWith(':generation')) throw new DOMException('Storage disabled', 'SecurityError');
          return get(key);
        };
        try { selecting.forget('multiple'); }
        finally { localStorage.getItem = get; }
      };
      if (stage === 'before') invalidate();
      if (stage === 'during') {
        localStorage.setItem = (key, value) => {
          localStorage.setItem = save;
          invalidate();
          save(key, value);
        };
      }
      writer.remember({ ...f.hint, notes: { to: 110 } });
      if (stage === 'after') invalidate();
      const fresh = await open();
      assert.equal(fresh.hint, undefined, stage);
      fresh.remember({ ...f.hint, accountId: otherId });
      invalidate();
      assert.equal((await open()).hint?.accountId, otherId, stage);
      (await open()).forget('multiple');
    }
  });
}

test('multiple matches retire concurrent first-use writes even if the opening generation read failed', async t => {
  const f = await fixture();
  const localStorage = storage(), get = localStorage.getItem;
  Object.defineProperty(globalThis, 'window', { value: { localStorage }, configurable: true });
  t.after(() => { Reflect.deleteProperty(globalThis, 'window'); });
  const open = async () => (await browserReconnection({ profile: 'first' }, midenTestnet, f.account.address, new AbortController().signal))!;
  for (const state of ['empty', 'retired', 'previous version', 'stale', 'damaged']) for (const recover of [true, false]) {
    localStorage.clear();
    if (state !== 'empty') {
      (await open()).remember(f.hint);
      const key = localStorage.key(0)!, old = get(key)!;
      (await open()).forget('multiple');
      if (state === 'previous version') localStorage.removeItem(key);
      if (state === 'stale') localStorage.setItem(key, old);
      if (state === 'damaged') localStorage.setItem(key, '{');
    }
    const writer = await open();
    const blocked = (key: string) => {
      if (key.endsWith(':generation')) throw new DOMException('Storage disabled', 'SecurityError');
      return get(key);
    };
    localStorage.getItem = blocked;
    const selecting = await open();
    localStorage.getItem = get;
    writer.remember(f.hint);
    if (!recover) localStorage.getItem = blocked;
    selecting.forget('multiple');
    localStorage.getItem = get;
    assert.equal((await open()).hint, undefined, state);
    (await open()).remember(f.hint);
    localStorage.getItem = blocked;
    selecting.forget('multiple');
    localStorage.getItem = get;
    assert.equal((await open()).hint?.accountId, id);
  }
});

test('successive interruptions during a write cannot carry a discarded selection into the next generation', async t => {
  const f = await fixture();
  const localStorage = storage(), get = localStorage.getItem, save = localStorage.setItem;
  Object.defineProperty(globalThis, 'window', { value: { localStorage }, configurable: true });
  t.after(() => { Reflect.deleteProperty(globalThis, 'window'); });
  const open = async () => (await browserReconnection({ profile: 'repeat' }, midenTestnet, f.account.address, new AbortController().signal))!;
  for (let turn = 0; turn < 3; turn++) {
    const writer = await open(), selecting = await open();
    localStorage.setItem = (key, value) => {
      localStorage.setItem = save;
      localStorage.getItem = name => {
        if (name.endsWith(':generation')) throw new DOMException('Storage disabled', 'SecurityError');
        return get(name);
      };
      try { selecting.forget('multiple'); }
      finally { localStorage.getItem = get; }
      save(key, value);
    };
    writer.remember(f.hint);
    assert.equal((await open()).hint, undefined, 'interruption ' + turn);
  }
  (await open()).remember({ ...f.hint, accountId: otherId });
  assert.equal((await open()).hint?.accountId, otherId);
});

test('a Mainnet reconnect cannot load, repair or retire a Testnet hint or session marker, even with identical endpoints', async t => {
  const f = await fixture();
  const localStorage = storage(), sessionStorage = storage();
  Object.defineProperty(globalThis, 'window', { value: { localStorage, sessionStorage }, configurable: true });
  t.after(() => { Reflect.deleteProperty(globalThis, 'window'); });
  const access = (deployment: MidenNetwork) => browserReconnection({ profile: 'user', session: 'login' }, deployment,
    f.account.address, new AbortController().signal);
  const old = await access(midenTestnet);
  old!.remember(f.hint);
  const oldKey = localStorage.key(0)!;
  assert.ok(oldKey.startsWith('gotty:reconnect:1:'));
  const original = localStorage.getItem(oldKey);
  sessionStorage.setItem(oldKey, 'existing login');
  const same = { ...midenTestnet, network: 'mainnet', genesisCommitment: midenMainnet.genesisCommitment } as const;
  const main = (await access(same))!;
  assert.equal(main.hint, undefined);
  assert.equal(await main.store!.load('session'), null);
  main.remember({ ...f.hint, accountId: otherId });
  assert.equal((await access(same))?.hint?.accountId, otherId);
  assert.equal((await access({ ...same, tokenId: same.tokenId.toUpperCase() }))?.hint?.accountId, otherId);
  assert.equal((await access({ ...same, guardianCommitment: midenMainnet.guardianCommitment }))?.hint, undefined);
  assert.equal((await access({ ...same, genesisCommitment: midenTestnet.genesisCommitment }))?.hint, undefined);
  main.forget();
  assert.equal(localStorage.getItem(oldKey), original);
  assert.equal(sessionStorage.getItem(oldKey), 'existing login');
  assert.equal((await access(midenTestnet))?.hint?.accountId, f.hint.accountId);
});
