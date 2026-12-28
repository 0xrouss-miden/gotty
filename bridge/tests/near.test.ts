import assert from 'node:assert/strict';
import test from 'node:test';
import { bech32m } from '@scure/base';
import { decodeFunctionData, erc20Abi, getAddress } from 'viem';
import { createNearBridge, nearRoutes, type NearTransfer } from '../src/providers/near/provider.ts';
import { createNearHandler } from '../src/providers/near/server.ts';
import { depositPlan } from '../src/providers/near/deposit.ts';
import { intent } from '../src/providers/near/quote.ts';
import { sameSender, sourceHash } from '../src/providers/near/routes.ts';
import { api, destination, fakeKey, fixture, neverFetch, recipient, routeFor, signal, url } from './near-fixture.ts';
import { signed } from './near-signed-quotes.ts';

function request(body: unknown, init?: RequestInit) {
  return new Request(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), ...init });
}

test('NEAR Intents normalizes EVM transaction hashes without accepting placeholders or changing Bitcoin format', () => {
  const hash = '0x' + 'ab'.repeat(32);
  for (const route of nearRoutes) {
    if (!('chainId' in route)) continue;
    assert.equal(sourceHash(route, hash.toUpperCase()), hash);
    assert.throws(() => sourceHash(route, '0X' + '0'.repeat(64)), /transaction hash/);
    assert.throws(() => sourceHash(route, hash.slice(2)), /transaction hash/);
  }
  const bitcoin = routeFor('bitcoin');
  assert.equal(sourceHash(bitcoin, hash.slice(2).toUpperCase()), hash.slice(2));
  assert.throws(() => sourceHash(bitcoin, hash), /transaction hash/);
  assert.throws(() => sourceHash(bitcoin, '0'.repeat(64)), /transaction hash/);
});

test('all 22 routes are distinct and EVM deposits preserve the reviewed amount in base units', async () => {
  assert.equal(nearRoutes.length, 22);
  assert.equal(new Set(nearRoutes.map(route => route.id)).size, 22);
  // Independent of the adapter, from the portal's wallet-config/schema.ts.
  const chainIds = { ethereum: 1, base: 8453, arbitrum: 42161, polygon: 137, robinhood: 4663 };
  assert.equal(nearRoutes.filter(route => 'chainId' in route).length, 13);
  const sender = '0x' + '15'.repeat(20);
  const to = '0x' + '34'.repeat(20);
  for (const route of nearRoutes) {
    assert.ok(Object.isFrozen(route));
    assert.match(route.id, /^mainnet:near-.+-to-miden-/);
    if (!('chainId' in route)) continue;
    const amount = route.symbol === 'ETH' ? '3000000000000001' : '1000001';
    const plan = await depositPlan({ route: route.id, sender, amount, quote: { quote: { depositAddress: to } } } as NearTransfer, neverFetch, signal);
    assert.ok(Object.isFrozen(plan));
    assert.ok(plan.family === 'evm');
    assert.equal(route.chainId, chainIds[route.network], route.id);
    assert.equal(plan.chainId, chainIds[route.network], route.id);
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

test('Solana deposits use native lamports or the reviewed SPL mint and precision', async () => {
  const { quoteRequest: { refundTo: sender }, quote: { depositAddress: to } } = signed.solana;
  const amount = '9007199254740993';
  const routes = nearRoutes.filter(route => route.network === 'solana');
  assert.equal(routes.length, 4);
  for (const route of routes) {
    const plan = await depositPlan({ route: route.id, sender, amount, quote: { quote: { depositAddress: to } } } as NearTransfer, neverFetch, signal);
    assert.ok(Object.isFrozen(plan) && plan.family === 'solana');
    assert.equal(plan.from, sender);
    assert.equal(plan.to, to);
    if (route.symbol === 'SOL') {
      assert.ok(plan.instruction === 'transfer');
      assert.equal(plan.lamports, BigInt(amount));
    } else {
      assert.ok(plan.instruction === 'transferChecked' && route.mint);
      assert.equal(plan.mint, route.mint);
      assert.equal(plan.decimals, route.symbol === 'xBTC' ? 8 : 6);
      assert.equal(plan.amount, BigInt(amount));
      assert.equal(plan.createAssociatedTokenAccountIdempotent, true);
    }
  }
});

test('each NEAR token uses its own contract for storage and transfers the exact units to a registered receiver', async t => {
  const { quoteRequest: { refundTo: sender }, quote: { depositAddress: to } } = signed.near;
  const amount = '9007199254740993';
  const routes = nearRoutes.filter(route => route.network === 'near');
  assert.equal(routes.length, 4);
  for (const route of routes) {
    const contract = route.originAsset.slice('nep141:'.length);
    const fetch = t.mock.fn<typeof globalThis.fetch>(async (target, init) => {
      assert.equal(target, 'https://rpc.mainnet.fastnear.com');
      const { params } = JSON.parse(String(init?.body));
      assert.equal(params.method_name, 'storage_balance_of');
      assert.equal(params.account_id, contract);
      assert.deepEqual(JSON.parse(atob(params.args_base64)), { account_id: to });
      return Response.json({ id: 'gotty', result: { result: Array.from(new TextEncoder().encode('{"total":"1000"}')) } });
    });
    const plan = await depositPlan({ route: route.id, sender, amount, quote: { quote: { depositAddress: to } } } as NearTransfer, fetch, signal);
    assert.equal(fetch.mock.callCount(), 1);
    assert.ok(Object.isFrozen(plan) && plan.family === 'near');
    assert.equal(plan.signerId, sender);
    assert.equal(plan.receiverId, contract);
    assert.deepEqual(plan.actions, [
      { methodName: 'ft_transfer', gas: 30_000_000_000_000n, deposit: 1n, args: { receiver_id: to, amount } },
    ]);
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

test('Bitcoin sender matching accepts both valid Bech32 cases and preserves Base58 case', () => {
  const route = routeFor('bitcoin');
  const legacy = signed.bitcoin.quoteRequest.refundTo;
  assert.ok(sameSender(route, legacy, legacy));
  assert.ok(!sameSender(route, legacy, legacy.toLowerCase()));
  const taproot = bech32m.encode('bc', [1, ...bech32m.toWords(new Uint8Array(32).fill(1))]);
  const segwit = signed.bitcoin.quote.depositAddress;
  assert.ok(!sameSender(route, segwit, taproot));
  for (const address of [segwit, taproot]) {
    const upper = address.toUpperCase();
    const mixed = 'b' + upper.slice(1);
    assert.ok(sameSender(route, address, upper));
    assert.ok(sameSender(route, upper, address));
    assert.ok(!sameSender(route, mixed, address));
    assert.ok(!sameSender(route, address, mixed));
  }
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
    assert.throws(() => {
      // @ts-expect-error The signed request stays immutable in the public transfer.
      draft.quote.quoteRequest.amount = '0';
    }, TypeError);
    assert.throws(() => {
      // @ts-expect-error The provider's quoted output is immutable too.
      draft.quote.quote.amountOut = '0';
    }, TypeError);
    const address = quote.quote.depositAddress;
    await connect().submit(draft, { ...options, async send(plan, signal, beforeBroadcast) {
      if (plan.family === 'bitcoin') {
        assert.deepEqual(plan, { family: 'bitcoin', network: 'mainnet', from: draft.sender, to: address, satoshis: 100000n });
      } else if (plan.family === 'near') {
        assert.equal(plan.receiverId, signed.near.quoteRequest.originAsset.slice(7));
        assert.equal(plan.signerId, draft.sender);
        for (const action of plan.actions) {
          assert.throws(() => {
            if (action.methodName === 'ft_transfer') {
              // @ts-expect-error The wallet cannot edit the reviewed transfer.
              action.args.amount = '0';
            } else {
              // @ts-expect-error Registration must use the reviewed account.
              action.args.account_id = draft.sender;
            }
          }, TypeError);
        }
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
