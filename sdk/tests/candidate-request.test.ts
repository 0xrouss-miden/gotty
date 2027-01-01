import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { GuardianHttpClient, GuardianHttpError, RequestAuthPayload } from '@openzeppelin/guardian-client';
import { Eip712Signer } from '@openzeppelin/miden-multisig-client';
import type { TypedDataDefinition } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { connectEvmSigner, fromEip1193, fromTypedDataSigner } from '../src/evm.ts';
import { AccountObserver } from '../src/miden/account/observer.ts';
import { createAccountAuthority } from '../src/miden/guardian/authority.ts';
import { guardGuardianRead } from '../src/miden/guardian/client-compat.ts';
import { requestCandidateAbandonment } from '../src/miden/candidate-recovery/abandonment.ts';
import type { CandidateAbandonmentCheckpoint, ExpiredCandidateReview } from '../src/miden/candidate-recovery/types.ts';

const review: ExpiredCandidateReview = {
  version: 1, network: 'testnet', guardianCommitment: '0x' + '11'.repeat(32),
  accountId: '0xb9ed5b35ce20a1016f70b64e54aad7', nonce: 7,
  proposalId: '0x' + '22'.repeat(32), txId: '0x' + '33'.repeat(32),
  prevCommitment: '0x' + '44'.repeat(32), newCommitment: '0x' + '55'.repeat(32),
  boundBlock: 510, boundBlockCommitment: '0x' + '66'.repeat(32), approvalExpiresAt: 542,
  candidateTimestamp: '2026-11-20T09:12:50Z', observedTip: 548, acceptsSubmissions: true,
};
const { observedTip: _tip, acceptsSubmissions: _admission, ...identity } = review;
const requestedAt = '2026-11-20T09:26:11.451728Z';
const reply = {
  account_id: review.accountId, nonce: review.nonce, commitment: review.newCommitment,
  state: 'pending', abandon_requested_at: requestedAt,
};
const accepted = () => Response.json(reply, { status: 202 });
type RequestOptions = Parameters<typeof requestCandidateAbandonment>[0];

async function fixture(t: TestContext, receive: (init: RequestInit) => Promise<Response> | Response = accepted,
  onPrompt?: () => Promise<void> | void) {
  const owner = privateKeyToAccount(generatePrivateKey());
  const operation = new AbortController();
  const events: string[] = [];
  const prompts: TypedDataDefinition[] = [];
  const posts: { url: string; init: RequestInit }[] = [];
  const saved: CandidateAbandonmentCheckpoint[] = [];
  const wallet = fromTypedDataSigner({ address: owner.address, signTypedData: async data => {
    if (data.primaryType !== 'GuardianKeyDiscovery') {
      events.push('wallet');
      prompts.push(data);
      await onPrompt?.();
    }
    return owner.signTypedData(data);
  } });
  const binding = await connectEvmSigner({ wallet, signal: new AbortController().signal });
  const authority = createAccountAuthority(binding.signer, binding.assertActive, binding.signal);
  t.after(() => { authority.close(); binding.close(); });
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    events.push('post');
    posts.push({ url, init });
    return receive(init);
  });
  const saveCheckpoint: RequestOptions['saveCheckpoint'] = async (checkpoint, signal) => {
    assert.equal(signal, operation.signal);
    assert.ok(Object.isFrozen(checkpoint));
    events.push(checkpoint.phase);
    saved.push(JSON.parse(JSON.stringify(checkpoint)));
  };
  const run = (overrides: Partial<RequestOptions> = {}) => requestCandidateAbandonment({
    guardianUrl: 'https://guardian.invalid', signer: authority.signer, signal: operation.signal,
    review, check: authority.assertActive, revalidate: async () => { events.push('revalidate'); }, saveCheckpoint, ...overrides,
  });
  return { owner, run, operation, prompts, posts, events, saved, saveCheckpoint, signer: authority.signer, authority };
}

test('one reviewed candidate produces one owner-authenticated maintenance POST and two portable checkpoints', async t => {
  const f = await fixture(t);
  const mutable = { ...review, noteBytes: [17, 22], signature: 'private' };
  const result = await f.run({ review: mutable, saveCheckpoint: async (checkpoint, signal) => {
    await f.saveCheckpoint(checkpoint, signal);
    mutable.proposalId = mutable.txId;
  } });
  const prepared = { ...identity, phase: 'prepared' };
  const acknowledged = { ...identity, phase: 'acknowledged', guardianState: 'pending', abandonRequestedAt: requestedAt };
  assert.deepEqual(f.events, ['prepared', 'revalidate', 'wallet', 'revalidate', 'post', 'acknowledged']);
  assert.deepEqual(f.saved, [prepared, acknowledged]);
  assert.deepEqual(result, { status: 'acknowledged', checkpoint: acknowledged, persisted: true });
  const [{ url, init }] = f.posts;
  assert.equal(url, 'https://guardian.invalid/delta/candidate/abandon');
  assert.equal(init.method, 'POST');
  assert.equal(init.redirect, 'error');
  assert.equal(init.signal?.aborted, false);
  assert.equal(init.credentials, 'omit');
  assert.equal(init.cache, 'no-store');
  assert.equal(init.referrerPolicy, 'no-referrer');
  const body = JSON.parse(String(init.body));
  assert.deepEqual(body, { account_id: review.accountId, nonce: review.nonce, proposal_id: review.proposalId });
  const headers = new Headers(init.headers);
  assert.equal(headers.get('x-pubkey'), f.signer.publicKey);
  assert.equal(headers.get('x-auth-format'), 'eip712');
  assert.equal(f.prompts[0].primaryType, 'GuardianRequest');
  // The official signer verifies the supplied signature against the digest reconstructed from the actual wire body.
  const signature = headers.get('x-signature');
  const verifier = new Eip712Signer({ request: async () => signature }, f.signer.publicKey, f.owner.address);
  assert.equal(await verifier.signRequest(review.accountId, Number(headers.get('x-timestamp')), RequestAuthPayload.fromRequest(body)), signature);
});

test('candidate authentication forwards the configured Guardian endpoint to the owner', async t => {
  const f = await fixture(t);
  const signer = { ...f.signer, signRequestWithSignal: undefined, signRequest: t.mock.fn(f.signer.signRequest!) };
  await f.run({ signer });
  assert.deepEqual(signer.signRequest.mock.calls[0].arguments[3], { guardianEndpoint: 'https://guardian.invalid' });
});

test('a changed Guardian client cannot acknowledge a candidate without the reviewed dispatch', async t => {
  const f = await fixture(t);
  t.mock.method(GuardianHttpClient.prototype, 'abandonCandidate', async () => ({
    accountId: review.accountId, nonce: review.nonce, commitment: review.newCommitment,
    state: 'pending' as const, abandonRequestedAt: requestedAt,
  }));
  await assert.rejects(f.run(), /without submitting/);
  assert.deepEqual(f.events, ['prepared']);
  assert.equal(f.posts.length, 0);
});

test('a failed checkpoint, stale review, or rejected wallet prompt leaves the candidate untouched', async t => {
  for (const when of ['storage', 'before prompt', 'wallet rejection', 'after prompt'] as const) {
    await t.test(when, async t => {
      const failure = new Error(when);
      const f = await fixture(t, accepted, () => {
        if (when === 'wallet rejection') throw Object.assign(failure, { code: 4001 });
      });
      let validations = 0;
      await assert.rejects(f.run({
        saveCheckpoint: async (checkpoint, signal) => {
          if (when === 'storage') throw failure;
          await f.saveCheckpoint(checkpoint, signal);
        },
        revalidate: async () => {
          if (++validations === (when === 'before prompt' ? 1 : when === 'after prompt' ? 2 : -1)) throw failure;
        },
      }), when === 'wallet rejection' ? { code: 'wallet_request_rejected' } : error => error === failure);
      assert.equal(f.prompts.length, Number(when === 'wallet rejection' || when === 'after prompt'));
      assert.equal(f.posts.length, 0);
      assert.deepEqual(f.saved.map(record => record.phase), when === 'storage' ? [] : ['prepared']);
    });
  }
});

test('canceling either candidate check drains its Guardian read before the next action on the session', async t => {
  for (const stage of ['before the signature', 'after the signature'] as const) {
    await t.test(stage, async t => {
      const f = await fixture(t);
      const observer = new AccountObserver(f.authority, async () => {});
      const guardian = new GuardianHttpClient('https://guardian.invalid');
      let enter!: () => void, release!: () => void;
      const entered = new Promise<void>(resolve => { enter = resolve; });
      const released = new Promise<void>(resolve => { release = resolve; });
      const check = () => f.operation.signal.throwIfAborted();
      const expectedPrompts = Number(stage === 'after the signature');
      const request = observer.exclusive(() => f.run({
        check,
        revalidate: () => f.authority.readOnly(() => guardGuardianRead(guardian, check, async () => {
          if (f.prompts.length === expectedPrompts) {
            enter();
            await released;
          }
          check();
        })),
      }), { drainOnAbort: f.operation.signal });
      const canceled = assert.rejects(request, { name: 'AbortError' });
      await entered;
      f.operation.abort();
      const next = observer.read(async () => guardian.getSession());
      const read = next.then(value => ({ value }), error => ({ error }));
      try { await new Promise<void>(resolve => setImmediate(resolve)); }
      finally { release(); }
      await canceled;
      assert.deepEqual(await read, { value: null });
      assert.equal(f.posts.length, 0);
      assert.equal(f.prompts.length, expectedPrompts);
    });
  }
});

test('canceling during EIP-1193 account authorization prevents the late maintenance prompt and POST', async t => {
  const owner = privateKeyToAccount(generatePrivateKey());
  const operation = new AbortController();
  let checking!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { checking = resolve; });
  const waiting = new Promise<void>(resolve => { release = resolve; });
  let hold = false, prompts = 0, saves = 0;
  const wallet = fromEip1193({ address: owner.address, provider: { async request(request) {
    if (request.method === 'eth_accounts') {
      if (hold) { checking(); await waiting; }
      return [owner.address];
    }
    prompts++;
    return owner.signTypedData(JSON.parse(request.params[1]));
  } } });
  const binding = await connectEvmSigner({ wallet, signal: new AbortController().signal });
  const authority = createAccountAuthority(binding.signer, binding.assertActive, binding.signal);
  t.after(() => { authority.close(); binding.close(); });
  const post = t.mock.method(globalThis, 'fetch', async () => accepted());
  const initial = prompts;
  hold = true;
  const action = requestCandidateAbandonment({ guardianUrl: 'https://guardian.invalid', signer: authority.signer,
    signal: operation.signal, review, check: authority.assertActive, revalidate: async () => {},
    saveCheckpoint: async () => { saves++; } });
  await started;
  operation.abort();
  await assert.rejects(action, { name: 'AbortError' });
  release();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(prompts, initial);
  assert.equal(post.mock.callCount(), 0);
  assert.equal(saves, 1);
  assert.equal(binding.signal.aborted, false);
});

test('Guardian replay rejection ends the action with the original 401 after exactly one owner signature', async t => {
  const f = await fixture(t, () => Response.json({
    code: 'authentication_replay', message: 'Request out of order.', meta: { retryable: true },
  }, { status: 401 }));
  const signer = { ...f.signer, signRequestWithSignal: undefined };
  await assert.rejects(f.run({ signer }), (error: unknown) => error instanceof GuardianHttpError && error.code === 'authentication_replay');
  assert.equal(f.posts.length, 1);
  assert.equal(f.prompts.length, 1);
  assert.deepEqual(f.saved.map(record => record.phase), ['prepared']);
});

test('cancellation after dispatch returns the saved identity for reconciliation', async t => {
  let started!: () => void;
  const dispatched = new Promise<void>(resolve => { started = resolve; });
  const f = await fixture(t, init => new Promise<Response>((_, reject) => {
    init.signal!.addEventListener('abort', () => reject(init.signal!.reason), { once: true });
    started();
  }));
  const result = f.run();
  await dispatched;
  const reason = new Error('Cancel this candidate operation.');
  f.operation.abort(reason);
  assert.equal(f.posts[0].init.signal?.reason, reason);
  assert.deepEqual(await result, { status: 'requestUnknown', checkpoint: { ...identity, phase: 'prepared' } });
  assert.deepEqual(f.saved.map(record => record.phase), ['prepared']);
  assert.equal(f.posts.length, 1);
});

test('a lost response or a response that cannot identify the request preserves only the original prepared checkpoint', async t => {
  const cases: Record<string, () => Response> = {
    'connection lost': () => { throw new TypeError('Connection closed after dispatch'); },
    'unexpected HTTP success': () => Response.json(reply, { status: 200 }),
    'service failure': () => Response.json({ message: 'Internal error' }, { status: 503 }),
    'invalid body': () => new Response('{', { status: 202 }),
    'wrong account': () => Response.json({ ...reply, account_id: '0xbc' }, { status: 202 }),
    'other nonce': () => Response.json({ ...reply, nonce: review.nonce + 1 }, { status: 202 }),
    'other candidate at this nonce': () => Response.json({ ...reply, commitment: review.prevCommitment }, { status: 202 }),
    'unknown state': () => Response.json({ ...reply, state: 'unexpected' }, { status: 202 }),
    'missing pending timestamp': () => Response.json({ ...reply, abandon_requested_at: undefined }, { status: 202 }),
    'impossible timestamp': () => Response.json({ ...reply, abandon_requested_at: '2027-02-30T10:00:00Z' }, { status: 202 }),
    'timestamp before this candidate': () => Response.json({ ...reply, abandon_requested_at: '2026-11-19T10:00:00Z' }, { status: 202 }),
  };
  for (const [name, receive] of Object.entries(cases)) {
    await t.test(name, async t => {
      const f = await fixture(t, receive);
      assert.deepEqual(await f.run(), { status: 'requestUnknown', checkpoint: { ...identity, phase: 'prepared' } });
      assert.equal(f.posts.length, 1);
      assert.equal(f.prompts.length, 1);
      assert.deepEqual(f.saved.map(record => record.phase), ['prepared']);
    });
  }
});

test('the caller keeps the validated acknowledgement when the second checkpoint write fails or is canceled', async t => {
  for (const state of ['abandoned', 'retained'] as const) {
    await t.test(state, async t => {
      const f = await fixture(t, () => Response.json({ ...reply, state, abandon_requested_at: undefined }, { status: 202 }));
      const result = await f.run({ saveCheckpoint: async (checkpoint, signal) => {
        await f.saveCheckpoint(checkpoint, signal);
        if (checkpoint.phase === 'acknowledged') {
          if (state === 'retained') { f.operation.abort(); await new Promise(() => {}); }
          throw new Error('Storage full');
        }
      } });
      assert.deepEqual(result, { status: 'acknowledged', checkpoint: { ...identity, phase: 'acknowledged', guardianState: state }, persisted: false });
      assert.deepEqual(f.saved.map(record => record.phase), ['prepared', 'acknowledged']);
      assert.equal(f.posts.length, 1);
    });
  }
});
