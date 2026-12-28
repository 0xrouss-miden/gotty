import assert from 'node:assert/strict';
import test from 'node:test';
import { encodeFunctionData, erc20Abi, keccak256, toBytes, zeroAddress, zeroHash } from 'viem';
import { getClaimHash, getCompactTypehash } from '@epoch-protocol/epoch-commons-sdk';
import { epochRoutes } from '../src/providers/epoch/provider.ts';
import { BridgeError } from '../src/core/errors.ts';
import { changeDuringDispatch } from './dispatch-fixture.ts';
import { amount, arbiter, compact, fixture, recipient, sender, tag, word } from './epoch-fixture.ts';

const witness = 'address tokenIn,uint256 tokenInAmount,address tokenOut,uint256 minTokenOut,uint256 destinationChainId,' +
  'bytes4 taskType,bytes32 protocolHashIdentifier,address recipient,string midenRecipientAccount,string midenFaucetId';

test('Epoch snapshots the requested recipient before checking the source network', async () => {
  const f = fixture();
  const quoting = f.begin();
  f.input.recipient = epochRoutes[0].faucetId;
  const quote = await quoting;
  assert.equal(quote.recipient, recipient);
  const request = f.state.requests.find(r => r.endpoint === '/checkIfDepositNeeded')!;
  const { mandate } = request.body.compact as { mandate: { midenRecipientAccount: string } };
  assert.equal(mandate.midenRecipientAccount, recipient);
});

test('Epoch pins the four active receive assets and registers a payout-bound Compact on Sepolia', async () => {
  assert.deepEqual(epochRoutes.map(r => [r.symbol, r.decimals, r.destinationDecimals]),
    [['USDC', 18, 6], ['DAI', 18, 6], ['USDT', 18, 6], ['WBTC', 18, 6]]);
  for (const route of epochRoutes) {
    const f = fixture(route);
    const { state } = f;
    const draft = await f.begin();
    assert.equal(draft.output, '991855');
    assert.equal((await f.check()).step, 'approve');
    await assert.rejects(f.submit('deposit'), BridgeError);
    await f.submit('approve');
    assert.equal((await f.check()).step, 'pending');
    state.block++;
    state.allowance = amount;
    assert.equal((await f.check()).step, 'deposit');
    await f.submit('deposit');
    await assert.rejects(f.submit('deposit'), BridgeError);
    state.block++;
    state.lock = amount;
    assert.equal((await f.check()).step, 'allocate');
    assert.equal(state.requests.filter(r => r.endpoint === '/compact').length, 0);
    await f.submit('allocate');
    await assert.rejects(f.submit('allocate'), BridgeError);
    const posts = state.requests.filter(r => r.endpoint === '/compact');
    assert.equal(posts.length, 1);
    const data = {
      arbiter, sponsor: sender, nonce: '66', expires: String((draft.state as { expires: number }).expires),
      id: String(BigInt(tag + route.token.slice(2))), lockTag: tag, token: route.token, amount: String(amount),
      mandate: { tokenIn: route.token, tokenInAmount: String(amount), tokenOut: zeroAddress, minTokenOut: draft.output,
        destinationChainId: '999999999', taskType: keccak256(toBytes('gettokenout')).slice(0, 10), protocolHashIdentifier: zeroHash,
        recipient: sender, midenRecipientAccount: recipient, midenFaucetId: route.faucetId },
    };
    assert.deepEqual(posts[0].body, {
      chainId: '11155111', compact: data, witnessTypeString: witness, isRegisteredOnchain: true, sponsorSignature: '0x',
    });
    const claimHash = getClaimHash({ ...data, arbiter, sponsor: sender, lockTag: BigInt(tag) }, witness);
    assert.equal(state.txs[1].logs[0].data, claimHash + getCompactTypehash(witness).slice(2));
    assert.deepEqual(state.requests.filter(r => r.endpoint === '/checkIfDepositNeeded').map(
      r => (r.body.compact as typeof data).mandate.minTokenOut), ['0', '991855', '991855']);
    assert.equal(state.calls.length, 2);
    assert.equal((await f.check()).step, 'pending');
    const destination = { status: 'completed', chainId: 999999999, transactionHash: word(5) };
    state.rows = [destination];
    assert.equal((await f.check()).step, 'pending', 'A provider report cannot discard a funded lock');
    state.lock = 0n;
    for (const rows of [[destination, { ...destination, transactionHash: word(6) }], [{ ...destination, transactionHash: word(0) }],
      [{ ...destination, chainId: 11155111 }], [destination, { ...destination, status: 'pending' }],
      [destination, { status: 'failed' }], [{ ...destination, transactionHash: '0x1234' }]]) {
      state.rows = rows;
      assert.equal((await f.check()).step, 'pending');
    }
    state.rows = [destination];
    const settled = await f.check();
    assert.equal(settled.step, 'settled');
    assert.equal(settled.midenTxId, word(5));
    assert.equal(settled.noteId, undefined);
    assert.equal(settled.block, undefined);
  }
});

test('Epoch disallows unreviewed output, modified mandates, wrong owners and malformed attempts', async () => {
  const f = fixture();
  const draft = await f.begin();
  const state = draft.state as object;
  for (const change of [{ route: 'mainnet' }, { route: epochRoutes[1].id }, { amount: '1' }, { output: '1' },
    { output: '0' }, { output: '1e6' }, { sender: compact }, { recipient: sender },
    ...[{ claimHash: word(1) }, { nonce: '67' }, { allocation: true }, { withdraw: { afterBlock: '1' } },
      { approve: { afterBlock: '-1' } }, { deposit: { afterBlock: '1', hash: '0x' } }].map(patch => ({ state: { ...state, ...patch } }))]) {
    assert.throws(() => f.connect().parse({ ...draft, ...change }, f.input), BridgeError);
  }
  assert.throws(() => f.connect().parse(draft, { ...f.input, sender: compact }), BridgeError);
  assert.throws(() => f.connect().parse(draft, { ...f.input, recipient: sender }), BridgeError);
  assert.deepEqual(f.connect().parse({ ...draft, state: { ...state, compact: sender, url: 'bad' } }, f.input), draft);
  assert.ok(Object.isFrozen(draft.state));
});

test('Epoch refuses unhealthy deployments, non-Compact calls and poor or mismatched quotes', async () => {
  for (const patch of [{ status: 'down' }, { compactAddresses: { 11155111: sender } }, { allocatorAddresses: {} },
    { arbiterAddresses: {} }, { compactExpirySeconds: 0 }, { compactExpiryBufferSeconds: undefined },
    { compactLockScope: 1 }, { compactLockResetPeriod: 7 }, { midenTestnetVirtualChainId: 1 }, { midenRecallBufferBlocks: -1 }]) {
    const f = fixture();
    Object.assign(f.state.health, patch);
    await assert.rejects(f.begin(), BridgeError);
    assert.equal(f.state.requests.length, 1);
  }
  for (const patch of [{ success: false }, { resourceLockRequired: false }, { tokenIn: '10' }, { tokenOut: '0' },
    { tokenOut: '9918.55' }, { tokenOut: '9'.repeat(32) }, { path: [[['bad']]] }]) {
    const f = fixture();
    Object.assign(f.state.quote, patch);
    await assert.rejects(f.begin(), BridgeError);
  }
  const f = fixture();
  await f.begin();
  Object.assign(f.state.quote, { tokenOut: '991854', tokenIn: String(amount), path: [] });
  await assert.rejects(f.submit('approve'), /minimum payout/);
  assert.equal(f.state.calls.length, 0);
});

test('Epoch guards the source chain, partial approvals, deployment drift and withdrawal locks', async () => {
  const f = fixture();
  const { state } = f;
  await f.begin();
  state.chain = 1;
  await assert.rejects(f.submit('approve'), /Sepolia/);
  state.chain = 11155111;
  state.withdrawal = 1;
  await assert.rejects(f.submit('approve'), BridgeError);
  state.withdrawal = 0;
  state.lock = 1n;
  await assert.rejects(f.submit('approve'), BridgeError);
  state.lock = 0n;
  state.allowance = 1n;
  assert.equal((await f.check()).step, 'reset');
  await f.submit('reset');
  state.block++;
  state.allowance = 0n;
  assert.equal((await f.check()).step, 'approve');
  state.balance = amount - 1n;
  await assert.rejects(f.submit('approve'), /balance/);
  state.balance = amount;
  state.simulation = false;
  await assert.rejects(f.submit('approve'), /simulate/);
  state.simulation = true;
  state.health.compactExpirySeconds++;
  await assert.rejects(f.submit('approve'), /timing/);
  assert.equal(state.calls.length, 1);
});

test('Epoch never offers a prior reset as the hash of a missing approval', async () => {
  const { begin, state, submit, options, check, connect, load } = fixture();
  state.allowance = 1n;
  await begin();
  await submit('reset');
  state.block++;
  state.allowance = 0n;
  assert.equal((await check()).step, 'approve');
  await assert.rejects(submit('approve', { async send(...args) {
    await options.send(...args);
    throw new Error('Lost approval reply');
  } }), /Lost approval reply/);
  const pending = await check();
  assert.equal(pending.recoverHash, true);
  assert.ok(!('approvalHash' in pending));
  assert.ok(!('approvalHash' in connect().evidence(load())));

  state.block++;
  state.allowance = amount;
  const recovered = await check(word(2));
  assert.equal(recovered.approvalHash, word(2));
  assert.equal(connect().evidence(recovered.transfer).approvalHash, word(2));
  assert.equal((await connect().check(recovered.transfer, options.signal)).step, 'deposit');
  assert.equal(state.calls.length, 2);
});

test('Epoch keeps a wallet-adjusted reset as the approval after depositing and reloading', async () => {
  const f = fixture();
  const { state } = f;
  state.allowance = 1n;
  await f.begin();
  await f.submit('reset');
  state.txs[0].call.data = encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [compact, amount] });
  state.block++;
  state.allowance = amount;
  const ready = await f.check();
  assert.equal(ready.step, 'deposit');
  assert.equal(ready.approvalHash, word(1));
  await f.submit('deposit');
  const evidence = f.connect().evidence(f.load());
  assert.deepEqual(evidence, { depositAttempted: true, sourceHash: word(2), approvalHash: word(1), details: (await f.check()).details });
  assert.equal((await f.check()).approvalHash, word(1));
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

test('Epoch rechecks quote expiry after wallet preparation', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = fixture();
  await f.begin();
  await assert.rejects(f.submit('approve', { async prepareWallet() { t.mock.timers.tick(60_000); } }), BridgeError);
  assert.equal((await f.check()).step, 'expired');
  assert.equal(f.state.calls.length, 0);
});

test('Epoch keeps a single spend checkpoint through concurrency, logout, and missing hash recovery', async () => {
  const f = fixture();
  f.state.allowance = amount;
  const draft = await f.begin();
  await assert.rejects(f.submit('deposit', { async save() { throw new Error('storage'); } }), /storage/);
  const controller = new AbortController();
  await assert.rejects(f.submit('deposit', { signal: controller.signal, async prepareWallet() { controller.abort(); } }), { name: 'AbortError' });
  assert.equal(f.state.calls.length, 0);
  await assert.rejects(f.submit('deposit', { async send(...args) {
    assert.equal((await f.check()).recoverHash, true);
    await f.options.send(...args);
    throw new Error('lost');
  } }), /lost/);
  await assert.rejects(f.submit('deposit', {}, draft), /conflicting/);
  assert.equal((await f.check()).step, 'pending');
  f.state.block++;
  f.state.lock = amount;
  f.state.scan = false;
  await assert.rejects(f.check(word(77)), BridgeError);
  const original = await f.check(word(1));
  assert.equal(original.sourceHash, word(1));
  f.state.scan = true;
  assert.deepEqual(await f.check(), original);
  await f.options.save(original.transfer, f.load());
  assert.equal((await f.check()).step, 'allocate');
  assert.equal(f.state.calls.length, 1);
});

test('Epoch saves the local hash before dispatch and rejects mismatched registration, calldata or status', async () => {
  const f = fixture();
  await f.begin();
  f.state.allowance = amount;
  await f.submit('deposit', { async send(call, signal, beforeBroadcast) {
    await beforeBroadcast(word(1));
    assert.equal((await f.check()).sourceHash, word(1));
    return f.options.send(call, signal, beforeBroadcast);
  } });
  f.state.block++;
  f.state.lock = amount;
  const tx = f.state.txs[0];
  f.state.registered = false;
  await assert.rejects(f.check(), /registered/);
  f.state.registered = true;
  tx.success = false;
  assert.equal((await f.check()).step, 'reverted');
  tx.success = true;
  tx.logs[0].data = word(0);
  await assert.rejects(f.check(), /registration/);
  tx.call.data = '0x';
  await assert.rejects(f.check(), /does not match/);
});

test('Epoch rechecks the original deposit after saving and before sending it to the solver', async () => {
  const f = fixture();
  f.state.allowance = amount;
  await f.begin();
  await f.submit('deposit');
  f.state.block++;
  f.state.lock = amount;
  const deposit = f.load();
  const { timestamp } = f.state;
  const posts = () => f.state.requests.filter(r => r.endpoint === '/compact').length;
  for (const change of [{ lock: amount + 1n }, { registered: false }, { withdrawal: 1 }, { timestamp: timestamp + 1300 }]) {
    assert.equal((await f.check()).step, 'allocate');
    await assert.rejects(f.submit('allocate', { async save(...args) {
      await f.options.save(...args);
      Object.assign(f.state, change);
    } }), BridgeError);
    assert.equal(posts(), 0);
    assert.deepEqual(f.load(), deposit);
    Object.assign(f.state, { lock: amount, registered: true, withdrawal: 0, timestamp });
  }
  await f.submit('allocate');
  assert.equal(posts(), 1);
  assert.equal(f.state.calls.length, 1);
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

test('Epoch releases an unsent deposit if its lock or allowance changes during storage', async () => {
  for (const change of [{ lock: amount }, { allowance: 0n }, { withdrawal: 1 }]) {
    const f = fixture();
    f.state.allowance = amount;
    const draft = await f.begin();
    await assert.rejects(f.submit('deposit', { async save(...args) {
      await f.options.save(...args);
      Object.assign(f.state, change);
    } }), BridgeError);
    assert.deepEqual(f.load(), draft);
    assert.equal(f.state.calls.length, 0);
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

test('Epoch follows a sped-up wallet deposit to allocation without dispatching a second call', async () => {
  for (const scan of [false, true]) {
    const f = fixture();
    f.state.allowance = amount;
    await f.begin();
    await f.submit('deposit');
    const replacement = word(9);
    f.state.txs[0].hash = replacement;
    f.state.block++;
    f.state.lock = amount;
    f.state.scan = scan;
    // The RPC dropped the original. Even a matching event cannot establish its nonce.
    const pending = await f.check();
    assert.equal(pending.recoverHash, true);
    assert.equal(pending.sourceHash, word(1));
    const found = await f.check(replacement);
    assert.equal(found.step, 'pending');
    assert.equal(found.sourceHash, replacement);
    await f.options.save(found.transfer, f.load());
    await assert.rejects(f.check(word(1)), /already confirmed/);
    assert.equal((await f.check()).step, 'allocate');
    assert.equal(f.state.calls.length, 1);
  }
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
