import assert from 'node:assert/strict';
import test from 'node:test';
import { BridgeError } from '../src/core/errors.ts';
import { approvalHash, depositHash } from './arc-fixture.ts';
import { fixture, total } from './cctp-fixture.ts';
import { changeDuringDispatch } from './dispatch-fixture.ts';

test('a stale Circle validation cannot override an expired source block or timestamp', async () => {
  for (const index of [0, 1]) {
    const { state, quote, check, submit } = fixture(index);
    await quote();
    if (index === 0) state.block = 801;
    else state.timestamp = 1_792_663_946 - 30;
    assert.equal((await check()).step, 'expired');
    await assert.rejects(submit('approve'), BridgeError);
    await assert.rejects(quote(), /expires/);
    assert.equal(state.calls.length, 0);

    for (const stage of ['prepare', 'attempt', 'signed'] as const) {
      const f = fixture(index);
      const draft = await f.quote();
      f.state.allowance = total;
      const changes = changeDuringDispatch(f.options.save, stage, depositHash, () => {
        if (index === 0) f.state.block = 800;
        else f.state.timestamp = 1_792_663_946;
      });
      await assert.rejects(f.submit('deposit', { ...f.options, ...changes }), /expires/);
      if (stage === 'signed') assert.equal(f.connect().evidence(f.load()).sourceHash, depositHash);
      else assert.deepEqual(f.load(), draft);
    }
  }
});

test('Arbitrum uses Circle validation for block deadlines independent of the L2 block number', async () => {
  const { state, quote, check } = fixture(2);
  state.expiry = { mode: 'BLOCK_NUMBER', expiresAtBlock: 800 };
  state.block = 9000;
  await quote();
  assert.equal((await check()).step, 'approve');
  state.secondsRemaining = 0;
  assert.equal((await check()).step, 'expired');
});

test('Circle refreshes the remaining window after each save, including Arbitrum block deadlines', async t => {
  t.mock.method(performance, 'now', () => 0);
  for (const index of [0, 1, 2]) {
    for (const stage of ['attempt', 'signed'] as const) {
      const { state, quote, submit, options, load, connect } = fixture(index);
      if (index === 2) state.expiry = { mode: 'BLOCK_NUMBER', expiresAtBlock: 800 };
      state.block = index === 2 ? 9000 : 797;
      state.secondsRemaining = 31;
      state.allowance = total;
      const draft = await quote();
      const changes = changeDuringDispatch(options.save, stage, depositHash, () => {
        state.block++;
        state.secondsRemaining = 19;
      });
      await assert.rejects(submit('deposit', { ...options, ...changes }), /expires/);
      if (stage === 'signed') assert.equal(connect().evidence(load()).sourceHash, depositHash);
      else assert.deepEqual(load(), draft);
    }
  }
});

test('a later Circle estimate cannot extend the window offered before signing', async t => {
  let elapsed = 0;
  t.mock.method(performance, 'now', () => elapsed);
  const { state, quote, submit, options, load } = fixture();
  state.secondsRemaining = 31;
  const draft = await quote();
  await assert.rejects(submit('approve', { ...options,
    async save(...args) {
      await options.save(...args);
      state.secondsRemaining = 120;
    },
    async send(_, _signal, beforeBroadcast) {
      elapsed = 1_000;
      await beforeBroadcast(approvalHash);
      return assert.fail('Unexpected broadcast');
    },
  }), /expires/);
  assert.deepEqual(load(), draft);
});

test('a later Circle estimate cannot restart the countdown after wallet preparation', async t => {
  let elapsed = 0;
  t.mock.method(performance, 'now', () => elapsed);
  const { quote, state, options, submit, load } = fixture();
  state.secondsRemaining = 31;
  const draft = await quote();
  await assert.rejects(submit('approve', { ...options,
    async prepareWallet(_sender, _signal, _call, checkDeadline) {
      assert.ok(checkDeadline);
      checkDeadline();
      state.secondsRemaining = 120;
      elapsed += 1_000;
      assert.throws(checkDeadline, /expires/);
    },
    async save() { assert.fail('Unexpected attempt'); },
  }), /expires/);
  assert.deepEqual(load(), draft);
  assert.equal(state.calls.length, 0);
});

test('the source timestamp limits wallet time when Iris reports a longer window', async t => {
  let elapsed = 0;
  t.mock.method(performance, 'now', () => elapsed);
  const { quote, state, options, submit, load } = fixture();
  state.timestamp = 1_792_663_946 - 31;
  const draft = await quote();
  await assert.rejects(submit('approve', { ...options,
    async send(_call, _signal, _beforeBroadcast, checkDeadline) {
      elapsed += 1_000;
      checkDeadline?.();
      return assert.fail('Unexpected approval prompt');
    },
  }), /expires/);
  assert.deepEqual(load(), draft);
});

test('a device sleeping during the last account read cannot extend a Circle quote', async t => {
  t.mock.method(performance, 'now', () => 0);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { quote, state, options, submit, load } = fixture(0);
  state.secondsRemaining = 31;
  const draft = await quote();
  await assert.rejects(submit('approve', { ...options,
    async send(_call, _signal, _beforeBroadcast, checkDeadline) {
      t.mock.timers.tick(120_000);
      checkDeadline?.();
      return assert.fail('Unexpected approval after waking');
    },
  }), /expires/);
  assert.deepEqual(load(), draft);
});

test('quote headroom includes the last validation and storage round trip', async context => {
  let elapsed = 0;
  context.mock.method(performance, 'now', () => elapsed);
  const { quote, options, submit, load, state } = fixture();
  const t = await quote();
  state.secondsRemaining = 31;
  state.allowance = total;
  await assert.rejects(submit('deposit', { ...options, async save(next, previous) {
    await options.save(next, previous);
    elapsed += 1_001;
  } }), /expires/);
  assert.deepEqual(t, load());
  assert.equal(state.calls.length, 0);
});

test('a local Circle burn cannot outlive its quote while signing or saving the hash', async context => {
  let elapsed = 0;
  context.mock.method(performance, 'now', () => elapsed);
  for (const delay of ['sign', 'save']) {
    const { quote, options, submit, load, state, connect } = fixture();
    const original = await quote();
    state.secondsRemaining = 31;
    state.allowance = total;
    await assert.rejects(submit('deposit', {
      ...options,
      async save(next, previous) {
        await options.save(next, previous);
        if (delay === 'save' && connect().evidence(next).sourceHash) elapsed += 32_000;
      },
      async send(call, _signal, beforeBroadcast) {
        if (delay === 'sign') elapsed += 32_000;
        await beforeBroadcast(depositHash);
        state.calls.push(call);
        return depositHash;
      },
    }), /expires/);
    assert.equal(state.calls.length, 0);
    if (delay === 'sign') assert.deepEqual(load(), original);
    else assert.equal(connect().evidence(load()).sourceHash, depositHash);
  }
});
