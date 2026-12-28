import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { base58, bech32m } from '@scure/base';
import { decodeFunctionData, erc20Abi, getAddress } from 'viem';
import { createNearBridge, nearRoutes, type NearSubmission, type NearTransfer } from '../src/providers/near/provider.ts';
import { createNearHandler } from '../src/providers/near/server.ts';
import { depositPlan } from '../src/providers/near/deposit.ts';
import { intent } from '../src/providers/near/quote.ts';
import { signed } from './near-fixtures.ts';

const signal = new AbortController().signal;
const api = 'https://1click.chaindefuser.com/v0/';
const fakeKey = 'fixture-partner-key';
const url = 'https://app.example/api/near';
const recipient = signed.bitcoin.quoteRequest.recipient;
const source = '17'.repeat(32);
const destination = '0x' + 'ab'.repeat(32);
const routeFor = (network: keyof typeof signed) => nearRoutes.find(r => r.originAsset === signed[network].quoteRequest.originAsset)!;
const neverFetch: typeof fetch = async () => { throw new Error('Unexpected request'); };

function request(body: unknown, init?: RequestInit) {
  return new Request(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), ...init });
}

async function fixture(t: TestContext, network: keyof typeof signed = 'bitcoin') {
  const quote = structuredClone(signed[network]);
  const { refundTo: sender, amount, deadline } = quote.quoteRequest;
  const route = routeFor(network).id;
  const now = Date.parse(deadline) - (network === 'bitcoin' ? 3_600_000 : 600_000);
  t.mock.timers.enable({ apis: ['Date'], now });
  const owner = { sender, recipient };
  const input = { route, amount: BigInt(amount) };
  const hash = network === 'bitcoin' ? source : base58.encode(new Uint8Array(network === 'solana' ? 64 : 32).fill(13));
  const status = {
    status: 'PENDING_DEPOSIT', updatedAt: quote.timestamp, quoteResponse: structuredClone(quote),
    swapDetails: { originChainTxHashes: [] as { hash: string }[], destinationChainTxHashes: [] as { hash: string }[],
      amountOut: undefined as string | undefined, refundedAmount: undefined as string | undefined },
  };
  const calls: Request[] = [];
  let notificationFails = false;
  const server: Parameters<typeof createNearHandler>[0] = {
    apiKey: fakeKey,
    async fetch(target, init) {
      assert.equal(this, server);
      const outbound = new Request(target, init);
      calls.push(outbound);
      if (outbound.url === api + 'quote') return Response.json(quote);
      if (outbound.url === api + 'deposit/submit' && notificationFails) return new Response(null, { status: 503 });
      return Response.json(status);
    },
  };
  const handler = createNearHandler(server);
  server.fetch = neverFetch;
  const local: typeof fetch = async (target, init) => {
    if (target === 'https://rpc.mainnet.fastnear.com') {
      const args = JSON.parse(String(init?.body)).params;
      const view = args.method_name === 'storage_balance_of' ? null : { min: '5000000' };
      return Response.json({ id: 'gotty', result: { result: Array.from(new TextEncoder().encode(JSON.stringify(view))) } });
    }
    assert.equal(target, '/api/near');
    assert.equal(init?.mode, 'same-origin');
    assert.equal(init?.referrerPolicy, 'same-origin');
    assert.equal(new Headers(init?.headers).get('authorization'), null);
    const incoming = new Request(url, init);
    incoming.headers.set('Origin', new URL(url).origin);
    const response = await handler(incoming);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.ok(!(await response.clone().text()).includes(fakeKey));
    return response;
  };
  const connect = () => {
    const client: { fetch: typeof fetch } = {
      fetch(target, init) { assert.equal(this, client); return local(target, init); },
    };
    const bridge = createNearBridge(owner, client);
    client.fetch = neverFetch;
    return bridge;
  };
  const draft = await connect().quote(input, signal);
  let json = JSON.stringify(draft);
  let prompts = 0;
  const load = () => connect().parse(JSON.parse(json));
  const options: NearSubmission = {
    signal,
    async approve(transfer, plan) {
      assert.deepEqual(transfer, draft);
      assert.ok(Object.isFrozen(plan));
      assert.ok(Object.isFrozen(transfer.quote.quote));
      return true;
    },
    async save(next, previous) {
      if (JSON.stringify(previous) !== json) throw new Error('CAS conflict');
      json = JSON.stringify(next);
    },
    async send(plan) {
      prompts++;
      assert.equal(plan.family, network);
      assert.equal(load().phase, 'attempted');
      return hash;
    },
  };
  return { connect, owner, hash, draft, load, options, status, calls, handler, input, prompts: () => prompts,
    failNotification() { notificationFails = true; },
    settle() {
      status.status = 'SUCCESS';
      status.swapDetails.originChainTxHashes = [{ hash }];
      status.swapDetails.destinationChainTxHashes = [{ hash: destination }];
      status.swapDetails.amountOut = draft.output;
    },
  };
}

test('22 pinned inbound routes build direct EVM payments and preserve integer source precision', async () => {
  assert.equal(nearRoutes.length, 22);
  assert.equal(new Set(nearRoutes.map(route => route.id)).size, 22);
  const sender = '0x' + '15'.repeat(20);
  const to = '0x' + '34'.repeat(20);
  for (const route of nearRoutes) {
    assert.ok(Object.isFrozen(route));
    assert.match(route.id, /^mainnet:near-.+-to-miden-/);
    if (!('chainId' in route) && route.symbol !== 'SOL') continue;
    const amount = route.symbol === 'ETH' ? '3000000000000001' : '1000001';
    const plan = await depositPlan({ route: route.id, sender, amount, quote: { quote: { depositAddress: to } } } as NearTransfer, neverFetch, signal);
    if (route.symbol === 'SOL') {
      assert.ok(plan.family === 'solana' && plan.instruction === 'transfer');
      assert.equal(plan.lamports, BigInt(amount));
      continue;
    }
    assert.ok(plan.family === 'evm' && 'chainId' in route);
    assert.equal(plan.chainId, route.chainId);
    assert.equal(plan.from, getAddress(sender));
    if (route.symbol !== 'ETH') {
      assert.ok(route.token);
      assert.equal(plan.to, getAddress(route.token));
      assert.equal(plan.value, 0n);
      assert.deepEqual(decodeFunctionData({ abi: erc20Abi, data: plan.data }), {
        functionName: 'transfer', args: [getAddress(to), BigInt(amount)],
      });
    } else {
      assert.ok(!('token' in route));
      assert.equal(plan.value, BigInt(amount));
      assert.equal(plan.to, to);
      assert.equal(plan.data, '0x');
    }
  }
});

test('a valid mainnet checksum cannot send an invalid Miden account to the quote service', async t => {
  const invalid = bech32m.encode('mm', bech32m.toWords(Uint8Array.of(232, ...Array(15).fill(255))));
  const fetch = t.mock.fn(neverFetch);
  const sender = signed.bitcoin.quoteRequest.refundTo;
  for (const suffix of ['', '_qr7qqq9wr6w']) {
    const client = createNearBridge({ sender, recipient: invalid + suffix }, { fetch });
    await assert.rejects(client.quote({ route: routeFor('bitcoin').id, amount: 1n }, signal), /Invalid Miden account ID/);
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test('the supported Miden wallet suffix preserves the NEAR recipient and resolves to the same account', async () => {
  const { AccountId } = await import('@miden-sdk/miden-sdk');
  const input = { route: routeFor('bitcoin').id, sender: signed.bitcoin.quoteRequest.refundTo, amount: '1' };
  const suffixed = recipient + '_qr7qqq9wr6w';
  const target = intent({ ...input, recipient: suffixed });
  assert.equal(target.recipient, suffixed);
  assert.throws(() => intent({ ...input, recipient: suffixed + '0' }), /mainnet address/);
  const original = AccountId.fromBech32(recipient);
  const wallet = AccountId.fromBech32(target.recipient);
  try { assert.equal(wallet.toString(), original.toString()); }
  finally { original.free?.(); wallet.free?.(); }
});

test('invalid mainnet accounts and out-of-range amounts stop before a quote leaves the client', async () => {
  const evm = nearRoutes.find(item => item.network === 'base')!;
  const senders = [
    [evm, '0x' + '00'.repeat(20)], [routeFor('near'), 'alice.testnet'],
    [routeFor('bitcoin'), '1BoatSLRHtKNngkdXEeobR76b53LETtpyA'], [routeFor('solana'), '1'.repeat(32)],
  ] as const;
  for (const [route, sender] of senders) {
    await assert.rejects(createNearBridge({ sender, recipient }, { fetch: neverFetch })
      .quote({ route: route.id, amount: 1n }, signal), /mainnet sender/);
  }
  for (const [network, amount] of [['solana', 1n << 64n], ['near', 1n << 128n], ['bitcoin', 2_100_000_000_000_001n]] as const) {
    const sender = signed[network].quoteRequest.refundTo;
    await assert.rejects(createNearBridge({ sender, recipient }, { fetch: neverFetch })
      .quote({ route: routeFor(network).id, amount }, signal), /source base units/);
  }
});

for (const network of ['bitcoin', 'solana', 'near'] as const) {
  test('signed ' + network + ' quote funds exactly the reviewed deposit and checks settlement after a reload', async t => {
    const { connect, calls, hash, draft, options, load, settle, prompts, status } = await fixture(t, network);
    const quote = signed[network];
    assert.equal((await connect().check(load(), signal)).step, 'deposit');
    const original = calls[0];
    assert.equal(original.url, api + 'quote');
    assert.equal(original.headers.get('authorization'), 'Bearer ' + fakeKey);
    assert.equal(original.redirect, 'error');
    assert.equal(original.referrerPolicy, 'no-referrer');
    const body = await original.json();
    assert.equal(body.originAsset, quote.quoteRequest.originAsset);
    assert.equal(body.destinationAsset, quote.quoteRequest.destinationAsset);
    assert.equal(body.dry, false);
    assert.equal(body.amount, draft.amount);
    assert.equal(body.refundTo, draft.sender);
    assert.equal(body.recipient, recipient);
    assert.equal(body.deadline, quote.quoteRequest.deadline);
    assert.equal(draft.minimumOutput, quote.quote.minAmountOut);
    const address = quote.quote.depositAddress;
    await connect().submit(draft, { ...options, async send(plan, signal, beforeBroadcast) {
      if (plan.family === 'bitcoin') {
        assert.deepEqual(plan, { family: 'bitcoin', network: 'mainnet', from: draft.sender, to: address, satoshis: 100000n });
      } else if (plan.family === 'near') {
        assert.equal(plan.receiverId, signed.near.quoteRequest.originAsset.slice(7));
        assert.equal(plan.signerId, draft.sender);
        assert.deepEqual(plan.actions, [
          { methodName: 'storage_deposit', gas: 30_000_000_000_000n, deposit: 5_000_000n, args: { account_id: address, registration_only: true } },
          { methodName: 'ft_transfer', gas: 30_000_000_000_000n, deposit: 1n, args: { receiver_id: address, amount: draft.amount } },
        ]);
      } else {
        assert.ok(plan.family === 'solana' && plan.instruction === 'transferChecked');
        assert.equal(plan.to, address);
        assert.equal(plan.mint, 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v');
        assert.equal(plan.decimals, 6);
        assert.equal(plan.amount, BigInt(draft.amount));
      }
      await beforeBroadcast(hash);
      assert.equal(load().sourceHash, hash);
      return options.send(plan, signal, beforeBroadcast);
    } });
    assert.equal(calls[1].url, api + 'deposit/submit');
    assert.deepEqual(await calls[1].json(), { depositAddress: address, txHash: hash });
    assert.equal(load().sourceHash, hash);
    assert.equal((await connect().check(load(), signal)).step, 'pending');
    assert.equal(calls[2].url, api + 'status?depositAddress=' + address);
    assert.equal(calls[2].method, 'GET');
    settle();
    Reflect.deleteProperty(status.quoteResponse, 'correlationId');
    Reflect.deleteProperty(status.quoteResponse.quoteRequest, 'quoteWaitingTimeMs');
    t.mock.timers.tick(7_200_000);
    const checked = await connect().check(load(), signal);
    assert.deepEqual(checked, { transfer: load(), step: 'settled', status: 'SUCCESS', midenTxId: destination, receivedAmount: draft.output });
    await assert.rejects(connect().submit(load(), options), /already attempted/);
    assert.equal(prompts(), 1);
  });
}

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
  for (const change of [{ originChainTxHashes: [] }, { destinationChainTxHashes: [] }, { amountOut: undefined }]) {
    settle();
    Object.assign(status.swapDetails, change);
    assert.equal((await check()).step, 'pending');
  }
  for (const change of [{ originChainTxHashes: [{ hash: 'bad' }] }, { destinationChainTxHashes: [{ hash: 'bad' }] },
    { originChainTxHashes: [{ hash }, { hash }] }, { amountOut: '1' }]) {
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

test('server accepts only bounded same-origin requests and suppresses upstream errors and secrets', async () => {
  let calls = 0;
  const handler = createNearHandler({ apiKey: fakeKey, async fetch() {
    calls++;
    return Response.json({ error: 'Bearer ' + fakeKey }, { status: 401 });
  } });
  const body = { action: 'quote', route: routeFor('bitcoin').id, sender: signed.bitcoin.quoteRequest.refundTo, recipient, amount: '100000' };
  for (const invalid of [{ action: 'other' }, { sender: 'bad' }, { recipient: 'mtst1bad' }, { recipient: recipient + '_abc' },
    { recipient: recipient.slice(0, -1) + '8' }, { amount: '0' }, { amount: '2.0' }, { amount: '5'.repeat(33000) },
    { route: 'mainnet:near-miden-wbtc-to-bitcoin-btc' }, { url: 'https://example.org' }]) {
    assert.equal((await handler(request({ ...body, ...invalid }))).status, 400);
  }
  for (const origin of ['https://other.example', 'null']) {
    const headers = { origin, 'Content-Type': 'application/json' };
    assert.equal((await handler(request(body, { headers }))).status, 400);
  }
  assert.equal((await handler(request(body, { signal: AbortSignal.abort() }))).status, 400);
  assert.equal(calls, 0);
  const response = await handler(request(body, { headers: { origin: new URL(url).origin, 'Content-Type': 'application/json' } }));
  assert.equal(response.status, 502);
  assert.ok(!(await response.text()).includes(fakeKey));
  assert.equal(calls, 1);
});
