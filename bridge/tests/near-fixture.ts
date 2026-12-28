import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { base58 } from '@scure/base';
import { createNearBridge, nearRoutes, type NearSubmission } from '../src/providers/near/provider.ts';
import { createNearHandler } from '../src/providers/near/server.ts';
import { signed } from './near-signed-quotes.ts';

export const signal = new AbortController().signal;
export const api = 'https://1click.chaindefuser.com/v0/';
export const fakeKey = 'fixture-partner-key';
export const url = 'https://app.example/api/near';
export const recipient = signed.bitcoin.quoteRequest.recipient;
export const source = '17'.repeat(32);
export const destination = '0x' + 'ab'.repeat(32);
export const routeFor = (network: keyof typeof signed) => nearRoutes.find(r => r.originAsset === signed[network].quoteRequest.originAsset)!;
export const neverFetch: typeof fetch = async () => { throw new Error('Unexpected request'); };

export async function fixture(t: TestContext, network: keyof typeof signed = 'bitcoin') {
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
