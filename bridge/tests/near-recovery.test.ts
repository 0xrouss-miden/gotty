import assert from 'node:assert/strict';
import test from 'node:test';
import { createNearBridge, type NearSubmission } from '../src/providers/near/provider.ts';
import { fixture, neverFetch, signal, source } from './near-fixture.ts';
import { signed } from './near-signed-quotes.ts';

test('owner changes, altered terms, unsupported instructions and stale quotes stop before a wallet prompt', async t => {
  const { connect, draft, options, owner, calls, input, prompts } = await fixture(t);
  const bridge = connect();
  for (const change of [{ sender: 'another' }, { recipient: 'mtst1wrong' }]) {
    assert.throws(() => createNearBridge({ ...owner, ...change }).parse(draft));
    await assert.rejects(createNearBridge({ ...owner, ...change }, { fetch: neverFetch }).quote(input, signal));
  }
  for (const patch of [{ route: 'mainnet:near-miden-wbtc-to-bitcoin-btc' }, { amount: '1' }, { id: 'different' },
    { output: '1' }, { minimumOutput: '1' }, { phase: 'unknown' }, { sourceHash: source }]) {
    assert.throws(() => bridge.parse({ ...draft, ...patch }));
  }
  for (const patch of [{ depositAddress: '3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLy' }, { depositMemo: 'memo' },
    { attachment: 'instruction' }, { depositAttachment: 'instruction' }, { amountOutUsd: '11' }]) {
    const changed = structuredClone(draft);
    Object.assign(changed.quote.quote, patch);
    await assert.rejects(bridge.submit(changed, options));
  }
  for (const patch of [{ dry: true }, { depositMode: 'MEMO' }, { recipient: 'mtst1wrong' }, { refundTo: 'other' },
    { destinationAsset: 'nep141:any' }, { amount: '1' }]) {
    const changed = structuredClone(draft);
    Object.assign(changed.quote.quoteRequest, patch);
    await assert.rejects(bridge.submit(changed, options));
  }
  await assert.rejects(bridge.submit(draft, { ...options, async approve() { return false; } }), /not approved/);
  t.mock.timers.tick(660_000);
  assert.equal((await bridge.check(draft, signal)).step, 'expired');
  await assert.rejects(bridge.submit(draft, options), /expired/);
  assert.equal(calls.length, 1);
  assert.equal(prompts(), 0);
});

test('reconnecting with the basic wallet suffix preserves the exact signed recipient and attempted receipt', async t => {
  const { connect, draft, options, load, owner, prompts } = await fixture(t);
  const restore = (recipient: string) => createNearBridge({ ...owner, recipient }, { fetch: neverFetch });
  const suffixed = owner.recipient + '_qr7qqq9wr6w';
  const wallet = restore(suffixed);
  assert.deepEqual(wallet.parse(draft), draft);
  assert.throws(() => wallet.parse({ ...draft, recipient: suffixed }), /does not match/);
  const receipt = await connect().submit(draft, options);
  assert.deepEqual(wallet.parse(load()), receipt);
  await assert.rejects(wallet.submit(load(), options), /already attempted/);
  for (const invalid of [owner.recipient + '_other', suffixed + '0', suffixed + '_qr7qqq9wr6w']) {
    assert.throws(() => restore(invalid).parse(load()), /another account/);
  }
  assert.equal(prompts(), 1);
});

test('one tab wins the durable claim, and a lost wallet reply recovers by the original signed deposit', async t => {
  const { connect, draft, options, load, settle, hash, prompts, status } = await fixture(t);
  const attempts = await Promise.allSettled([0, 1].map(() => connect().submit(draft, {
    ...options, async send(...args) { await options.send(...args); throw new Error('connection lost'); },
  })));
  assert.ok(attempts.every(item => item.status === 'rejected'));
  assert.equal(prompts(), 1);
  assert.equal(load().sourceHash, undefined);
  assert.equal(load().phase, 'attempted');
  await assert.rejects(connect().submit(load(), options), /already attempted/);
  assert.equal((await connect().check(load(), signal)).step, 'pending');
  settle();
  status.status = 'KNOWN_DEPOSIT_TX';
  assert.equal((await connect().check(load(), signal)).transfer.sourceHash, undefined);
  status.status = 'PROCESSING';
  const recovered = await connect().check(load(), signal);
  assert.equal(recovered.transfer.sourceHash, hash);
  await options.save(recovered.transfer, load());
  settle();
  assert.equal((await connect().check(load(), signal)).step, 'settled');
  assert.equal(prompts(), 1);
});

test('NEAR approval, save and dispatch keep the submitting host even if its methods are replaced', async t => {
  const { connect, draft, options, hash } = await fixture(t);
  const host: NearSubmission = {
    signal,
    async approve(...args) { assert.equal(this, host); return options.approve(...args); },
    async save(...args) { assert.equal(this, host); return options.save(...args); },
    async send(...args) { assert.equal(this, host); return options.send(...args); },
  };
  const submitting = connect().submit(draft, host);
  const unexpected = async () => assert.fail('A replacement callback was called');
  Object.assign(host, { approve: unexpected, save: unexpected, send: unexpected });
  assert.equal((await submitting).sourceHash, hash);
});

test('a different processing amount cannot pin a hash ahead of the actual NEAR deposit', async t => {
  const { connect, draft, options, load, settle, hash, status } = await fixture(t);
  await assert.rejects(connect().submit(draft, { ...options, async send() { throw new Error('lost'); } }), /lost/);
  status.status = 'PROCESSING';
  status.swapDetails.originChainTxHashes = [{ hash: 'ab'.repeat(32) }];
  for (const field of ['amountIn', 'depositedAmount']) {
    Object.assign(status.swapDetails, { [field]: '50000' });
    const checked = await connect().check(load(), signal);
    assert.deepEqual(checked, { transfer: load(), step: 'attention', status: 'PROCESSING' });
    Reflect.deleteProperty(status.swapDetails, field);
  }
  settle();
  const result = await connect().check(load(), signal);
  assert.equal(result.step, 'settled');
  assert.equal(result.transfer.sourceHash, hash);
});

test('storage failure, abort or expiry during the claim make no spending request', async t => {
  const { connect, draft, options, load, prompts } = await fixture(t);
  await assert.rejects(connect().submit(draft, { ...options, async save() { throw new Error('full'); } }), /full/);
  const controller = new AbortController();
  await assert.rejects(connect().submit(draft, { ...options, signal: controller.signal, async save(...args) {
    await options.save(...args); controller.abort();
  } }), { name: 'AbortError' });
  assert.deepEqual(load(), draft);
  await assert.rejects(connect().submit(draft, { ...options, async save(...args) {
    await options.save(...args); t.mock.timers.tick(660_000);
  } }), /expired/);
  assert.deepEqual(load(), draft);
  assert.equal(prompts(), 0);
});

test('a clock correction stops a new NEAR deposit without hiding a late transaction hash', async t => {
  const { connect, draft, options, load, prompts, hash, settle } = await fixture(t);
  const start = Date.now();
  const behind = Date.parse(draft.quote.timestamp) - 31_000;
  t.mock.timers.setTime(behind);
  assert.equal((await connect().check(load(), signal)).step, 'expired');
  await assert.rejects(connect().submit(draft, options), /expired/);
  assert.equal(prompts(), 0);
  t.mock.timers.setTime(start);
  await connect().submit(draft, { ...options, async send(...args) {
    const sent = await options.send(...args);
    t.mock.timers.setTime(behind);
    return sent;
  } });
  assert.equal(load().sourceHash, hash);
  await assert.rejects(connect().submit(load(), options), /already attempted/);
  t.mock.timers.setTime(start);
  settle();
  assert.equal((await connect().check(load(), signal)).step, 'settled');
  assert.equal(prompts(), 1);
});

test('a slow device clock cannot extend a NEAR quote while waiting for consent', async t => {
  const { connect, draft, options, load, prompts } = await fixture(t);
  let elapsed = 0;
  t.mock.method(performance, 'now', () => elapsed);
  await assert.rejects(connect().submit(draft, { ...options,
    async approve() {
      elapsed = draft.expiresAt - Date.now();
      t.mock.timers.setTime(draft.expiresAt - 1);
      return true;
    },
  }), /expired/);
  assert.deepEqual(load(), draft);
  assert.equal(prompts(), 0);
});

test('a NEAR host can stop an expired quote after its final account read', async t => {
  const { connect, draft, options, load, prompts } = await fixture(t);
  await assert.rejects(connect().submit(draft, { ...options,
    async send(plan, signal, beforeBroadcast, checkDeadline) {
      t.mock.timers.setTime(draft.expiresAt);
      checkDeadline?.();
      return options.send(plan, signal, beforeBroadcast);
    },
  }), /expired/);
  assert.equal(prompts(), 0);
  assert.equal(load().phase, 'attempted');
});

test('a late wallet reply survives logout, with no notification or retry', async t => {
  const { connect, draft, options, load, calls, hash } = await fixture(t);
  const controller = new AbortController();
  await assert.rejects(connect().submit(draft, { ...options, signal: controller.signal, async send() {
    controller.abort(); return hash;
  } }), { name: 'AbortError' });
  assert.equal(load().sourceHash, hash);
  assert.equal(calls.length, 1);
  await assert.rejects(connect().submit(load(), options), /already attempted/);
});

test('a local signer cannot change the original hash after its pre-broadcast checkpoint', async t => {
  const { connect, draft, options, load, hash } = await fixture(t);
  await assert.rejects(connect().submit(draft, { ...options, async send(_plan, _signal, beforeBroadcast) {
    await beforeBroadcast(hash); return 'bb'.repeat(32);
  } }), /hash changed/);
  assert.equal(load().sourceHash, hash);
});

test('an abort during the hash write stops a local broadcast without reopening a wallet attempt', async t => {
  const { connect, draft, options, load, hash } = await fixture(t);
  const controller = new AbortController();
  let broadcast = false;
  await assert.rejects(connect().submit(draft, {
    ...options, signal: controller.signal,
    async save(next, previous) {
      await options.save(next, previous);
      if (next.sourceHash) controller.abort();
    },
    async send(_plan, _signal, beforeBroadcast) {
      await beforeBroadcast(hash);
      broadcast = true;
      return hash;
    },
  }), { name: 'AbortError' });
  assert.equal(load().sourceHash, hash);
  assert.equal(broadcast, false);
  await assert.rejects(connect().submit(load(), options), /already attempted/);
});

test('the client independently rejects a changed quote echo even with a matching deposit and hash', async t => {
  const { connect, draft, options, load, owner, settle, status } = await fixture(t);
  await connect().submit(draft, options);
  settle();
  const client = createNearBridge(owner, { fetch: async () => Response.json(status) });
  status.quoteResponse.quote.amountOutUsd = '999';
  await assert.rejects(client.check(load(), signal), /signature/);
  status.quoteResponse.quote.amountOutUsd = signed.bitcoin.quote.amountOutUsd;
  status.quoteResponse.quoteRequest.deadline = '2026-11-16T12:31:36.171Z';
  await assert.rejects(client.check(load(), signal), /does not match/);
});

test('conflicting 1Click origin hashes require attention and preserve the original receipt', async t => {
  const { connect, draft, options, load, settle, status, hash, prompts } = await fixture(t);
  const receipt = await connect().submit(draft, options);
  settle();
  const other = { hash: 'be'.repeat(32) };
  for (const origins of [[other], [{ hash }, other]]) {
    status.swapDetails.originChainTxHashes = origins;
    for (const state of ['PROCESSING', 'SUCCESS', 'REFUNDED']) {
      status.status = state;
      const checked = await connect().check(load(), signal);
      assert.deepEqual(checked, { transfer: receipt, step: 'attention', status: state });
      assert.equal(checked.transfer.sourceHash, hash);
    }
  }
  assert.deepEqual(load(), receipt);
  assert.equal(prompts(), 1);
});

test('conflicting 1Click deposit amounts require attention before reporting success or a refund', async t => {
  const { connect, draft, options, load, settle, status, hash, prompts } = await fixture(t);
  const receipt = await connect().submit(draft, options);
  const check = () => connect().check(load(), signal);
  for (const field of ['amountIn', 'depositedAmount']) {
    settle();
    Object.assign(status.swapDetails, { [field]: '50000' });
    for (const origin of [hash, 'be'.repeat(32)]) {
      status.swapDetails.originChainTxHashes = [{ hash: origin }];
      assert.deepEqual(await check(), { transfer: receipt, step: 'attention', status: 'SUCCESS' });
    }
    status.status = 'REFUNDED';
    status.swapDetails.originChainTxHashes = [{ hash }];
    status.swapDetails.destinationChainTxHashes = [];
    status.swapDetails.refundedAmount = '98000';
    assert.deepEqual(await check(), { transfer: receipt, step: 'attention', status: 'REFUNDED' });
    Object.assign(status.swapDetails, { [field]: '-1' });
    await assert.rejects(check());
    Reflect.deleteProperty(status.swapDetails, field);
    assert.equal((await check()).step, 'refunded');
    status.swapDetails.refundedAmount = undefined;
  }
  assert.deepEqual(load(), receipt);
  assert.equal(prompts(), 1);
});

test('notification failure is harmless, and missing evidence never proves settlement', async t => {
  const { connect, draft, options, load, hash, settle, status, failNotification } = await fixture(t);
  failNotification();
  assert.equal((await connect().submit(draft, options)).sourceHash, hash);
  const check = () => connect().check(load(), signal);
  settle();
  status.swapDetails.amountOut = '9223372034707292160';
  assert.equal((await check()).step, 'settled');
  for (const change of [{ originChainTxHashes: [] }, { destinationChainTxHashes: [] }, { amountOut: undefined }]) {
    settle();
    Object.assign(status.swapDetails, change);
    assert.equal((await check()).step, 'pending');
  }
  for (const change of [{ originChainTxHashes: [{ hash: 'bad' }] }, { destinationChainTxHashes: [{ hash: 'bad' }] },
    { originChainTxHashes: [{ hash }, { hash }] }, { amountOut: '1' }, { amountOut: '9223372034707292161' }]) {
    settle();
    Object.assign(status.swapDetails, change);
    await assert.rejects(check());
  }
  settle();
  status.status = 'REFUNDED';
  status.swapDetails.refundedAmount = '98000';
  status.swapDetails.destinationChainTxHashes = [];
  assert.equal((await check()).step, 'refunded');
  status.status = 'INCOMPLETE_DEPOSIT';
  assert.equal((await check()).step, 'attention');
  status.quoteResponse.quoteRequest.deadline = status.updatedAt;
  await assert.rejects(check());
});
