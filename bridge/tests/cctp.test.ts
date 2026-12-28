import assert from 'node:assert/strict';
import test from 'node:test';
import { pad } from 'viem';
import { WalletRequestDeclinedError, BridgeError } from '../src/core/errors.ts';
import { cctpRoutes } from '../src/providers/cctp/provider.ts';
import { fundingProvider } from '../src/index.ts';
import { approvalHash, depositHash, noteId, token } from './arc-fixture.ts';
import { fixture, sender } from './cctp-fixture.ts';
import { changeDuringDispatch } from './dispatch-fixture.ts';

const total = 1_075_000n;

test('direct and lazy Circle providers capture read services before the host reuses its options', async () => {
  for (const lazy of [true, false]) {
    const { services, input, controller, connect } = fixture();
    const { transport, fetch } = services;
    services.transport = function (chain) { assert.equal(this, services); return transport!(chain); };
    services.fetch = function (...args) { assert.equal(this, services); return fetch!(...args); };
    const creating = lazy ? fundingProvider(input.route, services) : connect();
    services.fetch = async () => assert.fail('Read crossed sessions');
    services.transport = () => assert.fail('Transport crossed sessions');
    const provider = await creating;
    assert.equal((await provider.quote(input, controller.signal)).route, input.route);
  }
});

test('all three sources approve the reviewed total and burn the full amount, even across reloads', async () => {
  assert.deepEqual(cctpRoutes.map(r => [r.provider, r.chain.id, r.domain, r.token]), [
    ['xreserve', 11155111, 0, '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238'],
    ['xreserve', 84532, 6, '0x036CbD53842c5426634e7929541eC2318f3dCF7e'],
    ['xreserve', 421614, 3, '0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d'],
  ]);
  for (const index of cctpRoutes.keys()) {
    const { state, quote, check, submit, connect, load } = fixture(index);
    assert.equal((await quote()).output, '1000000');
    const review = await check();
    assert.equal(review.step, 'approve');
    const costs = [
      { label: 'Circle fee', value: '0.075 USDC' },
      { label: 'Total before gas', value: '1.075 USDC' },
    ];
    assert.deepEqual(review.details?.slice(0, 2), costs);
    assert.match(review.details![2].value, index === 0 ? /Source block 800/ : /T.+Z$/);
    await assert.rejects(submit('deposit'), BridgeError);
    await submit('approve');
    const approving = await check();
    assert.equal(approving.approvalHash, approvalHash);
    assert.deepEqual(approving.details, costs);
    await assert.rejects(submit('approve'), BridgeError);
    state.approved = true;
    assert.equal((await check()).step, 'expired');
    state.allowance = total;
    assert.equal((await check()).step, 'deposit');
    await submit('deposit');
    assert.deepEqual(connect().evidence(load()), {
      depositAttempted: true, sourceHash: depositHash, approvalHash, forwardingFee: '75000', details: costs,
    });
    assert.equal((await check()).sourceHash, depositHash);
    state.secondsRemaining = 0;
    state.deposited = true;
    const checks = state.validationCount;
    for (const key of ['indexed', 'executed', 'attested'] as const) {
      assert.equal((await check()).step, 'pending');
      state[key] = true;
    }
    state.arc.block = undefined;
    assert.equal((await check()).noteId, undefined);
    state.arc.block = 75;
    const delivered = await check();
    assert.equal(delivered.step, 'delivered');
    assert.equal(delivered.block, 75);
    assert.equal(delivered.noteId, noteId);
    assert.equal(delivered.sourceHash, depositHash);
    assert.deepEqual(delivered.details, costs);
    assert.equal(state.validationCount, checks);
    await assert.rejects(submit('deposit'), BridgeError);
    assert.equal(state.calls.length, 2);
  }
});

test('reject changed fee, token, quote, services, expiry or validation before review', async () => {
  for (const patch of [
    { fee: 100n }, { feeToken: token }, { chain: 1 }, { secondsRemaining: 30 }, { secondsRemaining: 0 },
    ...[{ burnAmount: '100' }, { feeToken: token }, { signedQuote: '0x0' }, { issuedAt: 1_792_663_946 },
      { feeTotalAmount: '-1' }, { expiry: { mode: 'BLOCK_NUMBER' } }].map(quote => ({ quote })),
    ...[{ signedQuote: '0xdead' }, { feeToken: token }, { feeTotalAmount: '0' }, { nonce: '2' },
      { claimable: false }, { failedChecks: ['SIGNATURE_INVALID'] },
      { expiry: { mode: 'BLOCK_NUMBER', expiresAtBlock: 800, expired: false, secondsRemaining: 500 } },
      { items: Array(2).fill({ type: 'FORWARD', argsMatch: true }) },
      { items: [{ type: 'FORWARD', argsMatch: false }, { type: 'PRE_FINALITY', argsMatch: true }] },
    ].map(validation => ({ validation })),
  ]) {
    const { state, quote } = fixture();
    Object.assign(state, patch);
    await assert.rejects(quote(), BridgeError);
  }
});

test('saved JSON belongs to this wallet, route, amount and quote, with no configurable spender', async () => {
  const { connect, input, quote } = fixture();
  const t = await quote();
  assert.throws(() => connect().parse(t, { ...input, sender: token }), BridgeError);
  assert.throws(() => connect().parse(t, { ...input, recipient: sender }), BridgeError);
  assert.deepEqual(connect().parse({ ...t, spender: sender }, input), t);
  for (const patch of [{ route: 'mainnet' }, { output: '1' }, { amount: '-1', output: '-1' }, { state: null },
    ...[{ signedQuote: '0x' }, { fee: '0.1' }, { approval: { afterBlock: '-1' } }, { deposit: { afterBlock: '9', hash: '0x' } }]
      .map(value => ({ state: { ...t.state as object, ...value } }))]) {
    assert.throws(() => connect().parse({ ...t, ...patch }, input), BridgeError);
  }
});

test('wallet changes, paused deployments, simulations and stale saves stop before dispatch', async () => {
  for (const patch of [{ chain: 1 }, { executorPaused: true }, { handlerPaused: true }, { balance: total - 1n }, { approveResult: false },
    { fee: 75_001n }, { secondsRemaining: 0 }, { validation: { claimable: false } }]) {
    const { state, quote, submit } = fixture();
    await quote();
    Object.assign(state, patch);
    await assert.rejects(submit('approve'), BridgeError);
    assert.equal(state.calls.length, 0);
  }
  const { state, quote, check, submit, options, controller } = fixture();
  await quote();
  state.arc.remote = pad('0xff');
  await assert.rejects(submit('approve'), /issuer/);
  state.arc.remote = pad('0x4cbdcaffe75f0a317482224dae643600');
  await assert.rejects(submit('approve', { ...options, async save() { throw new Error('conflict'); } }), /conflict/);
  await assert.rejects(submit('approve', { ...options, async prepareWallet() { state.secondsRemaining = 30; } }), /expires/);
  assert.equal((await check()).step, 'expired');
  state.secondsRemaining = 120;
  await assert.rejects(submit('approve', { ...options, async prepareWallet() { controller.abort(); } }), { name: 'AbortError' });
  assert.equal(state.calls.length, 0);
});

test('a late local signer reply preserves the original hash before broadcast and after logout', async () => {
  const { quote, submit, options, controller, connect, load, state } = fixture();
  await quote();
  state.allowance = total;
  await assert.rejects(submit('deposit', { ...options, async send(call, signal, beforeBroadcast) {
    await beforeBroadcast(depositHash);
    assert.equal((await connect().check(load(), signal)).sourceHash, depositHash);
    assert.equal(call.from, sender);
    controller.abort();
    return depositHash;
  } }), { name: 'AbortError' });
  assert.equal((await connect().check(load(), new AbortController().signal)).sourceHash, depositHash);
});

test('ambiguous replies require the exact matching original transaction, and no new wallet prompt', async () => {
  for (const action of ['approve', 'deposit'] as const) {
    const { state, quote, submit, check, options, load } = fixture();
    const t = await quote();
    const hash = action === 'approve' ? approvalHash : depositHash;
    if (action === 'deposit') state.allowance = total;
    await assert.rejects(submit(action, { ...options, async send() { throw new WalletRequestDeclinedError(); } }), WalletRequestDeclinedError);
    assert.deepEqual(load(), t);
    await assert.rejects(submit(action, { ...options, async send(...args) { await options.send(...args); throw new Error('lost'); } }), /lost/);
    await assert.rejects(submit(action, options, t), /stale record/);
    assert.equal((await check()).recoverHash, true);
    await assert.rejects(submit(action), BridgeError);
    await assert.rejects(check(hash), /confirmed/);
    state[action === 'approve' ? 'approved' : 'deposited'] = true;
    state.badCalldata = true;
    await assert.rejects(check(hash), /reviewed Circle call/);
    state.badCalldata = false;
    state.offline = true;
    const recovered = await check(hash);
    assert.equal(recovered.sourceHash ?? recovered.approvalHash, hash);
    await options.save(recovered.transfer, load());
    await assert.rejects(check(hash), /missing/);
    await assert.rejects(check(), /Circle is unavailable/);
    state.offline = false;
    state.reverted = true;
    assert.equal((await check()).step, 'reverted');
    assert.equal(state.calls.length, 1);
  }
});

test('a mismatched source, forwarding message, executor, deposit, attestation or block cannot establish delivery', async () => {
  const { state, quote, submit, check } = fixture();
  await quote();
  state.allowance = total;
  await submit('deposit');
  state.deposited = state.indexed = state.executed = state.attested = true;
  state.attestedAmount = 1n;
  assert.equal((await check()).step, 'pending');
  state.attestedAmount = 1_000_000n;
  for (const patch of [{ sourceAmount: 1n }, { matches: 2 }, { executorNonce: pad('0xff') }, { depositor: sender },
    { arcBlock: undefined }, { arcBlock: pad('0x09') }, { output: 1n }, { transport: '0x43435450' },
    { payload: state.payload.replace('f4240', 'f4241') }]) {
    const before = { ...state };
    Object.assign(state, patch);
    await assert.rejects(check(), BridgeError);
    Object.assign(state, before);
  }
  state.arc.block = -1;
  await assert.rejects(check(), /inclusion block/);
  assert.equal(state.calls.length, 1);
});

test('Circle rechecks Arc forwarding, the issuer and the reviewed cost before burning USDC', async () => {
  for (const stage of ['prepare', 'attempt', 'signed'] as const) {
    for (const patch of [
      { arc: { remote: pad('0xff') } }, { arc: { registered: false } }, { arc: { chain: 1 } },
      { executorPaused: true }, { handlerPaused: true }, { balance: total - 1n }, { fee: 75_001n },
    ]) {
      const { state, quote, submit, options, load, connect } = fixture();
      const original = await quote();
      state.allowance = total;
      const changes = changeDuringDispatch(options.save, stage, depositHash, () => {
        if ('arc' in patch) Object.assign(state.arc, patch.arc);
        else Object.assign(state, patch);
      });
      await assert.rejects(submit('deposit', { ...options, ...changes }), BridgeError);
      if (stage === 'signed') assert.equal(connect().evidence(load()).sourceHash, depositHash);
      else assert.deepEqual(load(), original);
    }
  }
});

test('Circle rechecks the allowance including the fee after each checkpoint', async () => {
  for (const action of ['approve', 'deposit'] as const) {
    for (const stage of ['attempt', 'signed'] as const) {
      const { quote, options, submit, load, state, connect } = fixture();
      const original = await quote();
      const hash = action === 'deposit' ? depositHash : approvalHash;
      state.allowance = action === 'deposit' ? total : 0n;
      const changes = changeDuringDispatch(options.save, stage, hash, () => {
        state.allowance = action === 'deposit' ? total - 1n : total;
      });
      await assert.rejects(submit(action, { ...options, ...changes }), /allowance changed/);
      if (stage === 'attempt') assert.deepEqual(load(), original);
      else assert.equal(connect().evidence(load())[action === 'deposit' ? 'sourceHash' : 'approvalHash'], hash);
    }
  }
});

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
    async prepareWallet() {
      state.secondsRemaining = 120;
      elapsed += 1_000;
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

test('one competing tab dispatches while a stale approval or deposit checkpoint cannot', async () => {
  const { quote, state, submit, options, check } = fixture();
  const t = await quote();
  state.allowance = total;
  const results = await Promise.allSettled([submit('deposit', options, t), submit('deposit', options, t)]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal((await check()).sourceHash, depositHash);
  assert.equal(state.calls.length, 1);
});
