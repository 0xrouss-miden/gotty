import assert from 'node:assert/strict';
import test from 'node:test';
import { keccak256, toBytes } from 'viem';
import { BridgeError } from '../src/core/errors.ts';
import { amount, compact, fixture, sender, word } from './epoch-fixture.ts';

test('Epoch needs a single valid destination report before closing a cleared lock', async () => {
  const f = fixture();
  const { state } = f;
  await f.begin();
  state.allowance = amount;
  await f.submit('deposit');
  state.block++;
  state.lock = amount;
  await f.submit('allocate');
  state.lock = 0n;

  const destination = { chainId: 999999999, status: 'completed', transactionHash: word(15) };
  for (const change of [{ chainId: [999999999] }, { chainId: '999999999.0' }, { status: ['success'] },
    { transactionHash: word(0).toUpperCase() }]) {
    state.rows = [{ ...destination, ...change }];
    const status = await f.check();
    assert.equal(status.step, 'pending');
    assert.equal(status.midenTxId, undefined);
  }
  state.rows = [{ chainId: 11155111, status: 'success', transactionHash: word(1) },
    { chainId: '999999999', status: 'SUCCESS', transactionHash: destination.transactionHash.toUpperCase() }];
  const settled = await f.check();
  assert.equal(settled.step, 'settled');
  assert.equal(settled.midenTxId, destination.transactionHash);
});

test('Epoch retains the same nonce after a lost allocation reply and can refund while the allocator is offline', async () => {
  const f = fixture();
  const { state } = f;
  await f.begin();
  state.allowance = amount;
  await f.submit('deposit');
  state.block++;
  state.lock = amount;
  state.loseAllocation = true;
  await assert.rejects(f.submit('allocate'), BridgeError);
  assert.equal((await f.check()).step, 'pending');
  assert.equal(state.requests.at(-1)?.endpoint, '/intentStatus/' + sender + '/66');
  await assert.rejects(f.submit('allocate'), BridgeError);
  assert.equal(state.requests.filter(r => r.endpoint === '/compact').length, 1);
  state.offline = true;
  state.timestamp += 1300;
  state.lock += 1n;
  assert.equal((await f.check()).step, 'pending');
  state.lock = amount;
  assert.equal((await f.check()).step, 'recover');
  await f.submit('recover');
  assert.equal((await f.check()).step, 'pending');
  state.block++;
  state.withdrawal = 1;
  state.readyAt = state.timestamp + 3900;
  await assert.rejects(f.submit('withdraw'), BridgeError);
  state.timestamp = state.readyAt;
  state.withdrawal = 2;
  await f.submit('withdraw');
  state.block++;
  state.lock = 0n;
  const refund = await f.check();
  assert.equal(refund.step, 'refunded');
  const saved = f.connect().evidence(f.load());
  assert.deepEqual(saved.details, refund.details);
  assert.deepEqual(saved.details?.slice(-2), [
    { label: 'Recovery transaction', value: word(2) },
    { label: 'Refund transaction', value: word(3) },
  ]);
  state.txs[2].logs[0].blockHash = word(99);
  await assert.rejects(f.check(), /refund/);
  state.txs[2].logs = [];
  await assert.rejects(f.check(), /refund/);
  assert.equal(state.calls.length, 3);
});

test('Epoch recognizes mixed-case wallet hashes for a confirmed deposit and a pending withdrawal request', async () => {
  const f = fixture();
  const { state } = f;
  const send: typeof f.options.send = async (...args) => {
    await f.options.send(...args);
    const tx = state.txs.at(-1)!;
    tx.hash = word(state.txs.length + 9);
    return `0x${tx.hash.slice(2).toUpperCase()}`;
  };
  await f.begin();
  state.allowance = amount;
  await f.submit('deposit', { send });
  state.block++;
  state.lock = amount;
  const saved = f.load();
  const result = await f.check();
  assert.equal(result.step, 'allocate');
  assert.deepEqual(result.transfer, saved);

  state.timestamp += 1300;
  await f.submit('recover', { send });
  state.block++;
  state.txs[1].block = state.block + 1;
  assert.equal((await f.check()).step, 'pending');
  await assert.rejects(f.submit('resumeRecovery'), BridgeError);
  assert.equal(state.calls.length, 2);
});

test('Epoch preserves deposit tracking after a failed recovery and only retries with explicit consent', async () => {
  const f = fixture();
  const { state } = f;
  await f.begin();
  state.allowance = amount;
  await f.submit('deposit');
  state.block++;
  state.lock = amount;
  state.timestamp += 1300;
  await f.submit('recover');
  state.txs[1].success = false;
  state.block++;
  const result = await f.check();
  assert.equal(result.step, 'recover');
  assert.match(result.message, /reverted/);
  assert.equal(result.sourceHash, word(1));
  assert.equal(state.calls.length, 2);
  await assert.rejects(f.submit('deposit'), BridgeError);
  await f.submit('recover');
  assert.equal(state.calls.length, 3);
  assert.equal((await f.check()).step, 'pending');
});

test('Epoch separately confirms cancellation of an empty withdrawal and rereads the allowance', async () => {
  for (const withdrawal of [1, 2]) {
    const f = fixture();
    f.state.withdrawal = withdrawal;
    f.state.allowance = amount;
    await f.begin();
    assert.equal((await f.check()).step, 'disable');
    await assert.rejects(f.submit('deposit'), BridgeError);
    await f.submit('disable');
    assert.equal(f.state.calls[0].to, compact);
    assert.equal(f.state.calls[0].data.slice(0, 10), keccak256(toBytes('disableForcedWithdrawal(uint256)')).slice(0, 10));
    assert.equal((await f.check()).step, 'pending');
    f.state.block++;
    await assert.rejects(f.submit('disable'), BridgeError);
    f.state.withdrawal = 0;
    f.state.allowance = 0n;
    assert.equal((await f.check()).step, 'approve');
    await assert.rejects(f.submit('deposit'), BridgeError);
    await f.submit('approve');
    f.state.block++;
    f.state.allowance = amount;
    await f.submit('deposit');
    const evidence = f.connect().evidence(f.load());
    assert.deepEqual(evidence, { depositAttempted: true, sourceHash: word(3), approvalHash: word(2), details: (await f.check()).details });
    f.state.block++;
    f.state.withdrawal = 2;
    await assert.rejects(f.submit('disable'), BridgeError);
    assert.equal(f.state.calls.length, 3);
  }
});

test('Epoch refuses to cancel funded, inactive or changed locks even during storage', async () => {
  const f = fixture();
  const draft = await f.begin();
  await assert.rejects(f.submit('disable'), BridgeError);
  f.state.withdrawal = 2;
  f.state.lock = 1n;
  await assert.rejects(f.submit('disable'), BridgeError);
  f.state.lock = 0n;
  await assert.rejects(f.submit('disable', { async prepareWallet() { f.state.lock = amount; } }), BridgeError);
  f.state.lock = 0n;
  await assert.rejects(f.submit('disable', { async save(...args) {
    await f.options.save(...args);
    f.state.lock = amount;
  } }), BridgeError);
  assert.deepEqual(f.load(), draft);
  f.state.lock = 0n;
  f.state.simulation = false;
  await assert.rejects(f.submit('disable'), /simulate/);
  assert.equal(f.state.calls.length, 0);
});

test('Epoch recovers a missing cancellation hash and allows a new confirmation only after a proven revert', async () => {
  const f = fixture();
  await f.begin();
  f.state.withdrawal = 1;
  await assert.rejects(f.submit('disable', { async send(...args) {
    await f.options.send(...args);
    throw new Error('lost');
  } }), /lost/);
  f.state.block++;
  f.state.txs[0].success = false;
  assert.equal((await f.check()).recoverHash, true);
  await assert.rejects(f.submit('disable'), BridgeError);
  const original = await f.check(word(1));
  await f.options.save(original.transfer, f.load());
  const retry = await f.check();
  assert.equal(retry.step, 'disable');
  assert.match(retry.message, /reverted/);
  assert.equal(f.state.calls.length, 1);
  await f.submit('disable');
  f.state.block++;
  f.state.withdrawal = 0;
  assert.equal((await f.check()).step, 'approve');
  assert.equal(f.state.calls.length, 2);
});

test('Epoch keeps the original deposit if the locked balance changes while saving a refund request', async () => {
  const f = fixture();
  f.state.allowance = amount;
  await f.begin();
  await f.submit('deposit');
  f.state.block++;
  f.state.timestamp += 1300;
  const deposit = f.load();
  for (const action of ['recover', 'withdraw'] as const) {
    f.state.lock = amount;
    if (action === 'withdraw') f.state.withdrawal = 2;
    assert.equal((await f.check()).step, action);
    await assert.rejects(f.submit(action, { async save(...args) {
      await f.options.save(...args);
      f.state.lock = amount + 1n;
    } }), BridgeError);
    assert.deepEqual(f.load(), deposit);
    assert.equal(f.state.calls.length, 1);
  }
});

test('a local Epoch refund checks the shared lock after saving its signed hash', async () => {
  const f = fixture();
  f.state.allowance = amount;
  await f.begin();
  await f.submit('deposit');
  f.state.block++;
  f.state.timestamp += 1300;
  f.state.lock = amount;
  let writes = 0;
  await assert.rejects(f.submit('recover', {
    async save(...args) {
      await f.options.save(...args);
      if (++writes === 2) f.state.lock = amount + 1n;
    },
    async send(call, signal, beforeBroadcast) {
      await beforeBroadcast(word(2));
      return f.options.send(call, signal, beforeBroadcast);
    },
  }), /Epoch lock/);
  assert.equal(f.state.calls.length, 1);
  assert.equal(f.connect().evidence(f.load()).sourceHash, word(1));
  assert.equal((f.load().state as { recover: { hash: string } }).recover.hash, word(2));
});

test('Epoch keeps a missing refund hash if its transaction appears while saving the cancellation', async () => {
  for (const action of ['recover', 'withdraw'] as const) {
    const f = fixture();
    f.state.allowance = amount;
    await f.begin();
    await f.submit('deposit');
    f.state.block++;
    f.state.lock = amount;
    f.state.timestamp += 1300;
    if (action === 'withdraw') f.state.withdrawal = 2;
    const attempt = await f.submit(action);
    const delayed = f.state.txs.pop()!;
    f.state.block++;
    assert.equal((await f.check()).step, 'resumeRecovery');
    await assert.rejects(f.submit('resumeRecovery', { async save(...args) {
      await f.options.save(...args);
      if (!f.state.txs.includes(delayed)) f.state.txs.push(delayed);
    } }), BridgeError);
    assert.deepEqual(f.load(), attempt);
    assert.equal((await f.check()).step, action === 'recover' ? 'pending' : 'refunded');
    assert.equal(f.state.calls.length, 2);
  }
});

test('canceling a missing Epoch refund prompt preserves the deposit and requires a separate wallet review', async () => {
  const f = fixture();
  f.state.allowance = amount;
  await f.begin();
  await f.submit('deposit');
  f.state.block++;
  f.state.lock = amount;
  f.state.timestamp += 1300;
  for (const action of ['recover', 'withdraw'] as const) {
    if (action === 'withdraw') f.state.withdrawal = 2;
    await assert.rejects(f.submit(action, { async send() { throw new Error('lost'); } }), /lost/);
    await assert.rejects(f.submit('resumeRecovery'), BridgeError);
    f.state.block++;
    const resume = await f.check();
    assert.equal(resume.step, 'resumeRecovery');
    f.state.lock += 1n;
    await assert.rejects(f.submit('resumeRecovery'), BridgeError);
    f.state.lock = amount;
    await f.submit('resumeRecovery');
    assert.equal((await f.check()).step, action);
    assert.equal((await f.check()).sourceHash, word(1));
    await assert.rejects(f.submit('deposit'), BridgeError);
    assert.equal(f.state.calls.length, 1);
  }
});
