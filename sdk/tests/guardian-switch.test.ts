import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { bytesToHex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { AccountId, AuthSecretKey, MidenClient, NoteFile, RpcClient, TransactionProver, Word } from '@miden-sdk/miden-sdk';
import { AccountInspector, EcdsaSigner, MultisigClient } from '@openzeppelin/miden-multisig-client';
import { GuardianHttpError, type ConfigureRequest, type GuardianHttpClient } from '@openzeppelin/guardian-client';
import {
  connectMiden, fromTypedDataSigner, inspectGuardianSwitch, midenMainnet, midenTestnet, type GuardianRegistration,
  type GuardianSwitchCheckpoint, type GuardianSwitchOptions,
} from '@gotty/miden';
import { collectNotes, restoreNotes } from '../src/miden/guardian-switch/notes.ts';
import { createSwapChain } from './helpers/swap-fixture.ts';
import { createGuardianFixture } from './helpers/guardian-fixture.ts';
import { mockDeployment } from './helpers/network.ts';

test('a private SWAP return included between backup and restore is recovered from bare note details', async t => {
  const { chain, consume, maker, expectedReturn, note, openDevice } = await createSwapChain(t);
  const files = await collectNotes(chain, () => {});
  const expected = files.map(file => NoteFile.deserialize(Uint8Array.from(Buffer.from(file, 'base64'))))
    .filter(file => !file.noteId());
  assert.equal(expected.length, 1);
  const details = expected[0].detailsCommitment();
  assert.ok(details);
  const id = expectedReturn.id().toString();
  const backup = await chain.accounts.export(maker.id());
  assert.equal(await chain.notes.get(id), null);
  await consume(chain, note);
  const included = await chain.notes.get(id);
  assert.ok(included && included.isAuthenticated());
  assert.equal(included.detailsCommitment().toHex(), details);
  const fresh = await openDevice(chain, backup);
  await restoreNotes(fresh, files, () => {});
  const restored = await fresh.notes.get(id);
  assert.ok(restored && restored.isAuthenticated());
  assert.equal(restored.detailsCommitment().toHex(), details);
  await restoreNotes(fresh, files, () => {});
  assert.equal((await fresh.notes.list({ detailsCommitments: [details] })).length, 1);
});

for (const profile of [midenTestnet, midenMainnet]) {
  test(profile.network + ' Guardian change survives lost responses and restores fresh stores without another spending signature',
    t => exerciseSwitch(t, profile));
}
test('a late backup failure releases the Guardian proof without retiring or submitting',
  t => exerciseSwitch(t, midenMainnet, true));

async function exerciseSwitch(t: TestContext, profile: typeof midenTestnet | typeof midenMainnet, failBackup = false) {
  const f = await createGuardianFixture(t);
  const { guardianApi, accountId, header } = f;
  const device = await f.openDevice(f.chain, f.accountFile);
  const mainnet = profile.network === 'mainnet';
  const fee = mainnet ? '0xe69e6ca6e39df1b10c1e5399399feb' : (await device.feeFaucetId()).toString();
  const network = { ...profile, ...f.network, tokenId: mainnet ? profile.tokenId : fee };
  const operator = AuthSecretKey.ecdsaWithRNG();
  const key = new EcdsaSigner(operator);
  const target = { guardianUrl: 'https://new.invalid', guardianCommitment: key.commitment };
  const destination = { ...network, ...target };
  const files = await collectNotes(f.chain, () => {});
  assert.equal(files.length, 4);
  await restoreNotes(device, files, () => {});
  const signal = new AbortController().signal;
  const checkpoints: GuardianSwitchCheckpoint[] = [];
  const released = t.mock.fn();
  let cancelProbe: AbortController | undefined;
  let signatures = 0, submissions = 0, lookups = 0, registrations = 0;
  let latest = device;
  let visible = false, registered = false, oldAvailable = true;
  let current = f.state, height = header.blockNum(), serializedMockChain: Uint8Array | undefined;
  let committedId: string | undefined;
  const signer = privateKeyToAccount(bytesToHex(f.owner.serialize().subarray(1)));
  const wallet = fromTypedDataSigner({ address: signer.address, signTypedData(data) {
    if (data.primaryType === 'MidenTransaction') {
      assert.equal(checkpoints.at(-1)?.phase, 'before-signing');
      signatures++;
    }
    return signer.signTypedData(data);
  } });
  t.mock.method(globalThis, 'fetch', () => assert.fail('This switch must stay on MockChain'));
  function selectDeployment(client: MidenClient) {
    mockDeployment(t, client, profile.genesisCommitment);
    t.mock.method(client, 'feeFaucetId', async () => AccountId.fromHex(fee));
    return client;
  }
  selectDeployment(device);
  let probe = mainnet;
  t.mock.method(MidenClient, 'create', async () => {
    if (probe) {
      probe = false;
      return selectDeployment(await MidenClient.createMock());
    }
    if (!serializedMockChain) return device;
    latest = selectDeployment(await MidenClient.createMock({ serializedMockChain }));
    return latest;
  });
  if (mainnet) t.mock.method(guardianApi, 'getStatus', async () => ({
    status: 'ok', environment: 'cedar', version: '0.20.0', sessions: { requestAuthVersion: 2 },
  }));
  const create = t.mock.method(MultisigClient.prototype, 'create', () => assert.fail('Never create a replacement account'));
  t.mock.method(guardianApi, 'getPubkey', async function (this: GuardianHttpClient) {
    if (this.endpoint === target.guardianUrl && cancelProbe) {
      cancelProbe.abort();
      throw new Error('Public key probe interrupted');
    }
    if (this.endpoint === target.guardianUrl) return { commitment: key.commitment, pubkey: key.publicKey };
    if (!oldAvailable) throw new Error('Old Guardian is down');
    return { commitment: network.guardianCommitment, pubkey: new EcdsaSigner(f.guardian).publicKey };
  });
  t.mock.method(MultisigClient.prototype, 'startSession', async function (this: MultisigClient) {
    const pin = this.guardianClient.endpoint === target.guardianUrl ? key.commitment : network.guardianCommitment;
    return { storeId: pin + ':' + f.signer.commitment };
  });
  t.mock.method(guardianApi, 'lookupAccountByKeyCommitment', async function (this: GuardianHttpClient) {
    lookups++;
    return { accounts: this.endpoint === target.guardianUrl && !registered ? [] : [{ accountId }] };
  });
  t.mock.method(guardianApi, 'getState', async () => current);
  t.mock.method(guardianApi, 'getStateTail', async () => ({ state: current, queue: [], acceptsSubmissions: true }));
  let activeNonce = 1;
  let listed: 'current' | 'stale' | 'released' | 'outage' = 'current';
  t.mock.method(guardianApi, 'getCanonicalNonce', async () => {
    if (listed === 'outage') throw new Error('Current registration unavailable');
    if (listed === 'released') throw new GuardianHttpError(410, 'Released', JSON.stringify({
      code: 'account_released', message: 'Released', meta: { retryable: false },
    }));
    if (listed === 'stale') return { accountId, nonce: 0, commitment: f.state.commitment };
    return { accountId, nonce: activeNonce, commitment: current.commitment };
  });
  t.mock.method(RpcClient.prototype, 'getAccountDetails', async () => ({ commitment: () => Word.fromHex(current.commitment) }));
  t.mock.method(RpcClient.prototype, 'getAccountProof', async (...args: Parameters<RpcClient['getAccountProof']>) => {
    if (args[2] !== undefined) throw new Error('Historical account proofs are unavailable');
    return { blockNum: () => height, accountId: () => AccountId.fromHex(accountId), accountCommitment: () => Word.fromHex(current.commitment) };
  });
  t.mock.method(RpcClient.prototype, 'syncTransactions', async () => visible ? [{
    blockNum: () => header.blockNum() + 1, accountId: () => AccountId.fromHex(accountId), id: () => Word.fromHex(committedId!),
  }] : []);
  t.mock.method(guardianApi, 'configure', async function (this: GuardianHttpClient, request: ConfigureRequest) {
    assert.equal(this.endpoint, target.guardianUrl);
    assert.deepEqual(request, { accountId, auth: { MidenEcdsa: { cosigner_commitments: [f.signer.commitment] } },
      initialState: { accountId, data: current.stateJson.data } });
    registrations++;
    registered = true;
    listed = 'current';
    throw new Error('Registration reply lost');
  });

  const previous = await connectMiden({ network, wallet, signal });
  let cleanupInterrupted = false;
  t.after(async () => {
    if (cleanupInterrupted) await assert.rejects(previous.close(), /Failed to remove/);
    else await previous.close();
  });
  const options: GuardianSwitchOptions = {
    target,
    confirmSwitch(review) {
      assert.equal(review.noteCount, files.length);
      assert.equal(review.accountId, accountId);
      assert.equal(review.nonce, 2);
      assert.equal(review.feeFaucetId, fee);
      assert.equal(review.feeDecimals, 6);
      assert.equal(review.network, profile.network);
      assert.equal(review.genesisCommitment, profile.genesisCommitment);
      assert.deepEqual(review.target, target);
      assert.equal(review.previous.guardianCommitment, network.guardianCommitment);
      assert.equal(review.migratesHistory, false);
      assert.equal(review.canRecallPreviousPayments, false);
      return true;
    },
    async saveCheckpoint(checkpoint) {
      if (failBackup && checkpoint.phase === 'before-submission') throw new Error('Backup store unavailable');
      checkpoints.push({ ...checkpoint, bytes: checkpoint.bytes.slice() });
      return checkpoints.at(-1)!.bytes.slice();
    },
  };
  await assert.rejects(previous.switchGuardian(options), /pending Guardian proposals/);
  f.drafts.clear();
  f.post.mock.resetCalls();
  f.put.mock.resetCalls();
  oldAvailable = false;
  await assert.rejects(previous.switchGuardian(options), { name: 'GuardianUnavailableError' });
  oldAvailable = true;
  await assert.rejects(previous.switchGuardian({ ...options, target: network }), /different Guardian/);
  await assert.rejects(previous.switchGuardian({ ...options, target: {
    ...target, guardianUrl: network.guardianUrl + './',
  } }), /different Guardian/);
  await assert.rejects(previous.switchGuardian({ ...options, target: { ...target, guardianCommitment: f.signer.commitment } }), /signing key/);
  cancelProbe = new AbortController();
  await assert.rejects(previous.switchGuardian({ ...options, signal: cancelProbe.signal }), { name: 'AbortError' });
  cancelProbe = undefined;
  const offline = t.mock.method(device, 'sync', async () => { throw new Error('Note transport down'); });
  await assert.rejects(previous.switchGuardian(options), /Note transport down/);
  offline.mock.restore();
  await assert.rejects(previous.switchGuardian({ ...options, confirmSwitch: () => false }), /declined/);
  await assert.rejects(previous.switchGuardian({ ...options, saveCheckpoint: async checkpoint => {
    checkpoint.bytes[0] ^= 1;
    return checkpoint.bytes;
  } }), /differs from the original/);
  assert.equal(signatures, 0);
  assert.equal(checkpoints.length, 0);

  // A crash before entering the wallet leaves a useful note backup, not permission to change providers.
  let interrupted: Uint8Array | undefined;
  await assert.rejects(previous.switchGuardian({ ...options, saveCheckpoint: async checkpoint => {
    interrupted = checkpoint.bytes.slice();
    throw new Error('Storage interrupted');
  } }), /Storage interrupted/);
  assert.equal(signatures, 0);
  serializedMockChain = Uint8Array.from(await f.chain.serializeMockChain());
  const restoreOriginal = (checkpoint: Uint8Array) => connectMiden({ wallet, network, signal,
    recoverGuardianSwitch: { checkpoint, restore: 'previous' } });
  const original = await restoreOriginal(interrupted!);
  assert.equal(original.id, previous.id);
  assert.deepEqual(await collectNotes(latest, () => {}), files);
  await original.close();
  assert.equal(registrations, 0);
  // A concurrent, ordinary claim under the previous policy advances the account. The old
  // backup can restore unspent notes, but cannot restore an older balance or resurrect the claim.
  const source = await f.openDevice(f.chain, f.accountFile);
  await restoreNotes(source, files, () => {});
  await f.consume(source, (await source.notes.get(f.secondId))!.toNote());
  const advanced = (await source.accounts.get(accountId))!;
  const successor = { ...f.state, stateJson: { data: Buffer.from(advanced.serialize()).toString('base64') },
    commitment: advanced.to_commitment().toHex() };
  const resumedSource = async (backup: Uint8Array) => {
    const savedChain = serializedMockChain, priorHeight = height;
    serializedMockChain = Uint8Array.from(await source.serializeMockChain());
    activeNonce = 2;
    current = successor;
    height = await source.getSyncHeight();
    const resumed = await restoreOriginal(backup);
    try {
      assert.equal((await latest.accounts.get(accountId))!.to_commitment().toHex(), successor.commitment);
      assert.equal((await collectNotes(latest, () => {})).length, files.length - 1);
    } finally { await resumed.close(); }
    activeNonce = 1;
    current = f.state;
    height = priorHeight;
    serializedMockChain = savedChain;
  };
  await resumedSource(interrupted!);
  const oldLookups = lookups;
  serializedMockChain = undefined;

  const execute = device.transactions.executeRequest.bind(device.transactions);
  let postState = f.state;
  t.mock.method(device.transactions, 'executeRequest', async (...args: Parameters<typeof execute>) => {
    const execution = await execute(...args);
    const prove = execution.prove.bind(execution);
    t.mock.method(execution, 'prove', async () => {
      const proved = await prove({ prover: TransactionProver.newLocalProver() });
      const free = proved.proof.free?.bind(proved.proof);
      Object.defineProperty(proved.proof, 'free', { value: () => { released(); free?.(); } });
      const submit = proved.submit.bind(proved);
      t.mock.method(proved, 'submit', async () => {
        submissions++;
        const checkpoint = checkpoints.at(-1)!;
        assert.equal(checkpoint.phase, 'before-submission');
        committedId = checkpoint.txId;
        assert.equal(proved.proof.id().toHex(), checkpoint.txId);
        const sent = await submit();
        await sent.apply();
        await f.advance(device);
        const next = (await device.accounts.get(accountId))!;
        assert.equal(AccountInspector.fromAccount(next).guardianCommitment, key.commitment);
        const data = Buffer.from(next.serialize()).toString('base64');
        postState = { ...f.state, commitment: next.to_commitment().toHex(), stateJson: { data } };
        serializedMockChain = Uint8Array.from(await device.serializeMockChain());
        throw new Error('Submission reply lost');
      });
      return proved;
    });
    return execution;
  });
  if (failBackup) {
    await assert.rejects(previous.switchGuardian(options), /Backup store unavailable/);
    assert.deepEqual(checkpoints.map(item => item.phase), ['before-signing']);
    assert.equal(signatures, 1);
    assert.equal(released.mock.callCount(), 1);
    assert.equal(submissions, 0);
    assert.equal(previous.signal.aborted, false);
    return;
  }
  if (mainnet) {
    const dispose = device[Symbol.asyncDispose].bind(device);
    t.mock.method(device, Symbol.asyncDispose, async () => {
      await dispose();
      if (cleanupInterrupted) return;
      cleanupInterrupted = true;
      throw new Error('Failed to remove the old local store');
    });
  }
  const result = await previous.switchGuardian(options);
  assert.equal(result.cleanupFailed, mainnet ? true : undefined);
  assert.equal(result.status, 'unknown');
  assert.equal(released.mock.callCount(), 1);
  assert.equal(result.txId, committedId);
  assert.equal(signatures, 1);
  assert.equal(submissions, 1);
  assert.deepEqual(checkpoints.map(c => c.phase), ['before-signing', 'before-submission']);
  await assert.rejects(previous.switchGuardian(options));
  assert.equal(f.post.mock.callCount(), 0);
  assert.equal(f.put.mock.callCount(), 0);
  oldAvailable = false;
  const checkpoint = checkpoints[1].bytes;
  const inspect = { network: destination, checkpoint };
  const confirmRegistration = t.mock.fn((review: GuardianRegistration) => {
    assert.equal(review.accountId, accountId);
    assert.equal(review.noteCount, files.length);
    assert.equal(review.txId, result.txId);
    assert.equal(review.receives, 'private-account-state-and-owner-commitment');
    return true;
  });
  const recover = { network: destination, signal, wallet, recoverGuardianSwitch: { checkpoint, confirmRegistration } };
  const corrupted = checkpoint.slice();
  corrupted[corrupted.length - 1] ^= 1;
  for (const invalid of [{ ...inspect, checkpoint: corrupted }, { ...inspect, checkpoint: checkpoints[0].bytes },
    { ...inspect, network }, { ...inspect, network: { ...(mainnet ? midenTestnet : midenMainnet), ...target } }]) {
    await assert.rejects(inspectGuardianSwitch(invalid), /original private/);
  }
  assert.equal((await inspectGuardianSwitch(inspect)).status, 'pending');
  await assert.rejects(connectMiden(recover), /inclusion is unverified/);
  assert.equal(lookups, oldLookups);
  oldAvailable = true;
  await assert.rejects(restoreOriginal(checkpoint), /Expiry has not been verified/);
  height = result.txExpiresAt;
  assert.equal((await inspectGuardianSwitch(inspect)).status, 'pending');
  height = result.txExpiresAt + 1;
  assert.equal((await inspectGuardianSwitch(inspect)).status, 'expired');
  const newChain = serializedMockChain;
  serializedMockChain = Uint8Array.from(await f.chain.serializeMockChain());
  const expired = await restoreOriginal(checkpoint);
  assert.deepEqual(await collectNotes(latest, () => {}), files);
  await expired.close();
  serializedMockChain = newChain;
  await resumedSource(checkpoint);
  height = header.blockNum() + 1;
  activeNonce = 2;
  current = postState;
  visible = true;
  await assert.rejects(restoreOriginal(interrupted!), { code: 'account_state_changed' });
  await assert.rejects(restoreOriginal(checkpoint), /Expiry has not been verified/);
  oldAvailable = false;
  const beforeInspection = lookups;
  assert.deepEqual(await inspectGuardianSwitch(inspect), { status: 'included', txId: result.txId, block: height, accountId });
  await assert.rejects(connectMiden({ ...recover, accountId: f.maker.id().toString() }), /different wallet or account/);
  assert.equal(lookups, beforeInspection);
  await assert.rejects(connectMiden({ ...recover, recoverGuardianSwitch: { checkpoint, confirmRegistration: () => false } }), /declined/);
  assert.equal(registrations, 0);
  // A released or stale listing requires explicit re-registration. An outage never does.
  registered = true;
  listed = 'outage';
  await assert.rejects(connectMiden(recover), /Current registration unavailable/);
  listed = mainnet ? 'released' : 'stale';
  await assert.rejects(connectMiden({ ...recover, recoverGuardianSwitch: { checkpoint, confirmRegistration: () => false } }), /declined/);
  assert.equal(registrations, 0);
  await assert.rejects(connectMiden(recover), /Registration reply lost/);
  assert.equal(registrations, 1);
  for (let count = 0; count < 2; count++) {
    const session = await connectMiden(recover);
    try {
      assert.equal(session.id, accountId);
      assert.equal(session.recovered, true);
      assert.deepEqual(await collectNotes(latest, () => {}), files);
      assert.equal((await latest.accounts.get(accountId))!.to_commitment().toHex(), current.commitment);
    } finally { await session.close(); }
  }
  const later = await connectMiden(recover);
  try {
    await f.consume(latest, (await latest.notes.get(f.secondId))!.toNote(), undefined, operator);
    const paid = (await latest.accounts.get(accountId))!;
    current = { ...postState, stateJson: { data: Buffer.from(paid.serialize()).toString('base64') },
      commitment: paid.to_commitment().toHex() };
    serializedMockChain = Uint8Array.from(await latest.serializeMockChain());
    height = await latest.getSyncHeight();
    activeNonce = 3;
  } finally { await later.close(); }
  assert.equal((await inspectGuardianSwitch({ ...inspect, network: { ...destination, guardianUrl: 'https://NEW.invalid./' } })).status, 'included');
  const reopened = await connectMiden(recover);
  try {
    assert.equal((await latest.accounts.get(accountId))!.to_commitment().toHex(), current.commitment);
    assert.equal((await collectNotes(latest, () => {})).length, files.length - 1);
  } finally { await reopened.close(); }
  assert.equal(confirmRegistration.mock.callCount(), 1);
  assert.equal(create.mock.callCount(), 0);
  assert.equal(registrations, 1);
  assert.equal(submissions, 1);
  assert.equal(signatures, 1);
}
