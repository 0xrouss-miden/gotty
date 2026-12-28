import assert from 'node:assert/strict';
import test from 'node:test';
import { BridgeError } from '../src/core/errors.ts';
import { changeDuringDispatch } from './dispatch-fixture.ts';
import { amount, fixture, word } from './epoch-fixture.ts';

test('a fast device clock cannot extend the Epoch lock beyond its Sepolia lifetime', async t => {
  const start = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const { begin, state, check, submit } = fixture();
  const lifetime = state.health.compactExpirySeconds + state.health.compactExpiryBufferSeconds;
  state.allowance = amount;
  t.mock.timers.setTime(start + 86_400_000);
  await assert.rejects(begin(), /clock/);
  assert.equal(state.requests.filter(r => r.endpoint === '/checkIfDepositNeeded').length, 0);

  // A normal delay between blocks should still let the user deposit.
  t.mock.timers.setTime(start + 12_000);
  const draft = await begin();
  assert.equal((draft.state as { expires: number }).expires, state.timestamp + lifetime);
  await submit('deposit');
  t.mock.timers.setTime(start);
  state.block++;
  state.lock = amount;
  assert.equal((await check()).step, 'allocate');
  state.timestamp += lifetime;
  assert.equal((await check()).step, 'recover');
  assert.equal(state.calls.length, 1);
});

test('a saved Epoch quote far ahead of Sepolia cannot reach the wallet', async () => {
  const { begin, state, check, submit } = fixture();
  await begin();
  state.timestamp -= 86_400;
  for (const action of ['approve', 'deposit'] as const) {
    state.allowance = action === 'deposit' ? amount : 0n;
    assert.equal((await check()).step, 'expired');
    await assert.rejects(submit(action), BridgeError);
  }
  assert.equal(state.calls.length, 0);
});

test('Epoch treats the Compact as expired when Sepolia reaches its deadline before the local clock', async () => {
  const { begin, state, check, submit } = fixture();
  const draft = await begin();
  state.timestamp = (draft.state as { expires: number }).expires;
  for (const action of ['approve', 'deposit'] as const) {
    state.allowance = action === 'deposit' ? amount : 0n;
    assert.equal((await check()).step, 'expired');
    await assert.rejects(submit(action), BridgeError);
  }
  assert.equal(state.calls.length, 0);
});

test('Epoch checks the shorter quote window on Sepolia before dispatch without shortening the registered intent', async () => {
  const { begin, state, check, submit, options, load } = fixture();
  const draft = await begin();
  const { quotedAt } = draft.state as { quotedAt: number };
  state.allowance = amount;
  state.timestamp = quotedAt + 59;
  const changes = changeDuringDispatch(options.save, 'attempt', word(1), () => { state.timestamp++; });
  await assert.rejects(submit('deposit', changes), BridgeError);
  assert.deepEqual(load(), draft);
  assert.equal((await check()).step, 'expired');
  assert.equal(state.calls.length, 0);

  const included = fixture();
  included.state.allowance = amount;
  await included.begin();
  await included.submit('deposit');
  included.state.block++;
  included.state.lock = amount;
  included.state.timestamp += 61;
  assert.equal((await included.check()).step, 'allocate');
});

test('reading the same Sepolia block cannot extend the Epoch wallet deadline', async t => {
  let elapsed = 0;
  t.mock.method(performance, 'now', () => elapsed);
  const { begin, state, submit, load } = fixture();
  state.allowance = amount;
  const draft = await begin();
  const { quotedAt } = draft.state as { quotedAt: number };
  state.timestamp = quotedAt + 59;
  await assert.rejects(submit('deposit', {
    async send(_call, _signal, _beforeBroadcast, checkDeadline) {
      elapsed += 1_000;
      checkDeadline?.();
      return assert.fail('Unexpected deposit prompt');
    },
  }), /quote expired/);
  assert.deepEqual(load(), draft);
});

test('Epoch skips solver allocation if the Sepolia deadline passes during a save', async t => {
  let elapsed = 0;
  t.mock.method(performance, 'now', () => elapsed);
  const { begin, state, submit, options, load, check } = fixture();
  state.allowance = amount;
  const draft = await begin();
  const { expires } = draft.state as { expires: number };
  await submit('deposit');
  state.block++;
  state.lock = amount;
  state.timestamp = expires - 1;
  const deposit = load();
  assert.equal((await check()).step, 'allocate');
  await assert.rejects(submit('allocate', { async save(...args) {
    await options.save(...args);
    elapsed += 1_000;
  } }), /intent expired/);
  assert.deepEqual(load(), deposit);
  assert.ok(!state.requests.some(request => request.endpoint === '/compact'));
  state.timestamp = expires;
  assert.equal((await check()).step, 'recover');
});

test('Epoch stops if the Compact expires on Sepolia or the source balance falls before broadcast', async () => {
  for (const stage of ['prepare', 'attempt', 'signed'] as const) {
    for (const reason of ['expiry', 'balance']) {
      const { begin, state, submit, options, load, connect } = fixture();
      const draft = await begin();
      state.allowance = amount;
      const changes = changeDuringDispatch(options.save, stage, word(1), () => {
        if (reason === 'expiry') state.timestamp = (draft.state as { expires: number }).expires;
        else state.balance = amount - 1n;
      });
      await assert.rejects(submit('deposit', changes), BridgeError);
      if (stage === 'signed') assert.equal(connect().evidence(load()).sourceHash, word(1));
      else assert.deepEqual(load(), draft);
    }
  }
});

test('Epoch can save a late wallet reply and recover the deposit if the device clock moves back', async t => {
  const start = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const { state, begin, check, submit, connect, load, options } = fixture();
  const draft = await begin();
  state.allowance = amount;
  t.mock.timers.setTime(start - 1_000);
  assert.equal((await check()).step, 'expired');
  await assert.rejects(submit('deposit'), BridgeError);
  assert.equal(state.calls.length, 0);
  t.mock.timers.setTime(start);
  await submit('deposit', { async send(...args) {
    const hash = await options.send(...args);
    t.mock.timers.setTime(start - 1_000);
    return hash;
  } });
  assert.equal(connect().evidence(load()).sourceHash, word(1));
  state.block++;
  state.lock = amount;
  assert.equal((await check()).step, 'pending');
  await assert.rejects(submit('allocate'), BridgeError);
  state.timestamp = (draft.state as { expires: number }).expires;
  assert.equal((await check()).step, 'recover');
  assert.equal(state.calls.length, 1);
});

test('Epoch checks quote expiry during and after wallet preparation', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = fixture();
  await f.begin();
  await assert.rejects(f.submit('approve', {
    async prepareWallet(_sender, _signal, _call, checkDeadline) {
      assert.ok(checkDeadline);
      checkDeadline();
      t.mock.timers.tick(60_000);
      assert.throws(checkDeadline, /expired/);
    },
  }), BridgeError);
  assert.equal((await f.check()).step, 'expired');
  assert.equal(f.state.calls.length, 0);
});

test('Epoch releases an unsent checkpoint if storage takes the quote past expiry', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = fixture();
  const draft = await f.begin();
  await assert.rejects(f.submit('approve', { async save(...args) {
    await f.options.save(...args);
    t.mock.timers.tick(61_000);
  } }), /expired/);
  assert.equal(f.state.calls.length, 0);
  assert.deepEqual(f.load(), draft);
});

test('Epoch keeps a saved deposit hash but stops local broadcast when the quote expires during that write', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = fixture();
  await f.begin();
  f.state.allowance = amount;
  await assert.rejects(f.submit('deposit', {
    async save(...args) {
      await f.options.save(...args);
      if (f.connect().evidence(f.load()).sourceHash) t.mock.timers.tick(61_000);
    },
    async send(call, signal, beforeBroadcast) {
      await beforeBroadcast(word(1));
      return f.options.send(call, signal, beforeBroadcast);
    },
  }), /expired/);
  assert.equal(f.state.calls.length, 0);
  assert.equal(f.connect().evidence(f.load()).sourceHash, word(1));
});

test('Epoch never cancels against an expired quote or an earlier approval checkpoint', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = fixture();
  await f.begin();
  await f.submit('approve');
  f.state.block++;
  f.state.withdrawal = 2;
  f.state.allowance = amount;
  assert.equal((await f.check()).step, 'expired');
  await assert.rejects(f.submit('disable'), BridgeError);
  await f.begin();
  await assert.rejects(f.submit('disable', { async prepareWallet() { t.mock.timers.tick(60_000); } }), BridgeError);
  assert.equal((await f.check()).step, 'expired');
  assert.equal(f.state.calls.length, 1);
});
