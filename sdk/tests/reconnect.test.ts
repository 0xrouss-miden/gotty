import assert from 'node:assert/strict';
import { test } from 'node:test';
import { privateKeyToAccount, generatePrivateKey } from 'viem/accounts';
import { AccountId, Address, MidenClient } from '@miden-sdk/miden-sdk';
import { MultisigClient, type Multisig, type SessionKeyStore, type StoredSessionKey } from '@openzeppelin/miden-multisig-client';
import { bindEvmWallet, fromEip1193, fromTypedDataSigner } from '../src/evm.ts';
import { browserReconnection, grantStore, type Reconnection } from '../src/evm/reconnect.ts';
import { openAccount } from '../src/miden/account/open.ts';
import { createAccountAuthority } from '../src/miden/guardian/authority.ts';
import { midenTestnet, type MidenNetwork } from '../src/miden/network.ts';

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
const guardianCommitment = '0x' + '01'.repeat(32);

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
    guardian.getPubkey = async () => ({ commitment: guardianCommitment } as Awaited<ReturnType<typeof guardian.getPubkey>>);
    guardian.createSession = async () => ({
      signerCommitment: binding.signer.commitment, requestAuthVersion: 2, expiresAt: new Date(Date.now() + 3600000).toISOString(),
    });
    guardian.lookupAccountByKeyCommitment = async () => { throw Error('unexpected lookup'); };
    const policy = { accountId: id, account: { id: () => AccountId.fromHex(id) }, guardianCommitment,
      threshold: 1, signers: [{ scheme: 'ecdsa', commitment: binding.signer.commitment }] };
    multisigs.load = async selected => {
      assert.equal(selected, id);
      assert.ok(guardian.getSession());
      return policy as unknown as Multisig;
    };
    const reconnect: Reconnection = { hint, store: grantStore(db, currentTab, 'profile', login, binding.signal),
      remember() { assert.fail(); }, forget() { forgotten++; } };
    const open = (accountId?: string) => openAccount(client, multisigs, authority, midenTestnet.tokenId, { accountId }, () => {}, reconnect);
    return { open, host, authority, guardian, policy, multisigs };
  }
  return { connect, calls, records, account, tab, hint, forgotten: () => forgotten };
}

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
  localStorage.setItem(localStorage.key(0)!, '{');
  assert.equal((await open())!.hint, undefined);
  Object.defineProperty(win, 'localStorage', { get() { throw Error('disabled'); } });
  assert.equal(await open(), undefined);
});
