import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RpcClient } from '@miden-sdk/miden-sdk';
import { EcdsaSigner } from '@openzeppelin/miden-multisig-client';
import type { ExecutionDelta } from '@openzeppelin/guardian-client';
import {
  ReviewCanceledError, ReviewExpiredError, ReviewPreflightError, SpendingSignatureRejectedError, WalletRequestError,
} from '@gotty/miden/miden/errors';
import type { AccountSigner } from '../src/miden/guardian/authority.ts';
import { createClaimFixture } from './helpers/claim-fixture.ts';
import { deferred } from './helpers/payment-frame.ts';
import { useLocalProver } from './helpers/native-execution.ts';

test('expiry after reservation identifies only a fresh, unpublished claim', async t => {
  const { session, controls, prepare, header, drafts, otherDraft, approvals, post } = await createClaimFixture(t);
  controls.allowJournal = controls.walletAllowed = true;
  let tip = header.blockNum();
  const writes = post.mock.callCount();
  t.mock.method(RpcClient.prototype, 'getBlockHeaderByNumber', async (block?: number) =>
    block === undefined && tip !== header.blockNum() ? { blockNum: () => tip } : header);
  for (const published of [true, false]) {
    // The fixture starts with a proposal for this input already on Guardian.
    if (!published) drafts.delete(otherDraft.id);
    tip = header.blockNum();
    const review = await prepare();
    assert.equal(review.id === otherDraft.id, published);
    const expiry = review.expiresAt;
    assert.ok(expiry !== undefined);
    await assert.rejects(session.authorize(review.id, undefined, undefined, operation => {
      assert.equal(operation.proposalId, review.id);
      tip = expiry;
    }), error => {
      assert.ok(error instanceof ReviewExpiredError);
      assert.equal(error.code, 'review_expired');
      assert.equal('unsignedProposalId' in error, !published);
      assert.equal(error.unsignedProposalId, published ? undefined : review.id);
      assert.match(error.message, published ? /Check the original operation/ : /Prepare the transaction again/);
      return true;
    });
    assert.equal(tip, expiry);
  }
  assert.equal(approvals.mock.callCount(), 0);
  assert.equal(post.mock.callCount(), writes);
});

function assertCancellation(error: unknown, unsignedProposalId?: string) {
  assert.ok(error instanceof DOMException);
  assert.equal(error.name, 'AbortError');
  if (unsignedProposalId === undefined) {
    assert.ok(!(error instanceof ReviewCanceledError));
    assert.ok(!('unsignedProposalId' in error));
  } else {
    assert.ok(error instanceof ReviewCanceledError);
    assert.equal(error.unsignedProposalId, unsignedProposalId);
  }
  return true;
}

test('canceling an authorization queued behind history preserves the reason for that review only', async t => {
  const { session, guardianApi, prepare, drafts, otherDraft, approvals, post } = await createClaimFixture(t);
  const writes = post.mock.callCount();
  const history = t.mock.method(guardianApi, 'getDeltaHistory');
  for (const boundary of ['published', 'fresh', 'immediate']) {
    if (boundary === 'fresh') drafts.delete(otherDraft.id);
    const review = await prepare();
    assert.equal(review.id === otherDraft.id, boundary === 'published');
    const started = deferred<void>(), release = deferred<void>();
    let read: Promise<unknown> | undefined;
    if (boundary !== 'immediate') {
      history.mock.mockImplementationOnce(async () => {
        started.resolve();
        await release.promise;
        return { entries: [] };
      });
      read = session.getHistory();
      await started.promise;
    }

    const controller = new AbortController();
    const approval = session.authorize(review.id, controller.signal);
    session.cancelReview(review.id);
    controller.abort();
    release.resolve();
    await assert.rejects(approval, error => assertCancellation(error, boundary === 'published' ? undefined : review.id));
    await read;
    await assert.rejects(session.authorize(review.id), /Review the transaction again/);
  }
  assert.equal(approvals.mock.callCount(), 0);
  assert.equal(post.mock.callCount(), writes);
});

test('aborting the caller alone cannot identify an unsigned proposal like cancelReview can', async t => {
  const { session, controls, prepare, header, drafts, otherDraft, approvals, post } = await createClaimFixture(t);
  controls.allowJournal = controls.walletAllowed = true;
  const writes = post.mock.callCount();
  let onHeight: (() => void) | undefined;
  t.mock.method(RpcClient.prototype, 'getBlockHeaderByNumber', async (block?: number) => {
    if (block === undefined) onHeight?.();
    return header;
  });
  for (const boundary of ['published', 'fresh', 'caller', 'signer']) {
    if (boundary === 'fresh') drafts.delete(otherDraft.id);
    const review = await prepare();
    assert.equal(review.id === otherDraft.id, boundary === 'published');
    const controller = new AbortController();
    const cancel = () => {
      if (boundary !== 'caller') session.cancelReview(review.id);
      controller.abort();
    };
    if (boundary === 'signer') approvals.mock.mockImplementationOnce(async () => {
      cancel();
      throw new Error('The wallet reply was lost');
    });
    let reserved = false;
    await assert.rejects(session.authorize(review.id, controller.signal, undefined, () => {
      reserved = true;
      if (boundary !== 'signer') onHeight = cancel;
    }), error => {
      if (boundary === 'caller') assert.equal(error, controller.signal.reason);
      return assertCancellation(error, boundary === 'fresh' ? review.id : undefined);
    });
    onHeight = undefined;
    assert.ok(reserved);
    assert.equal(approvals.mock.callCount(), Number(boundary === 'signer'));
    assert.equal(post.mock.callCount(), writes);
    session.cancelReview(review.id);
  }
});

test('ending a session before signer handoff keeps the original outcome for a published proposal', async t => {
  const { session, controls, prepare, otherDraft, approvals, post } = await createClaimFixture(t);
  controls.allowJournal = true;
  const review = await prepare();
  assert.equal(review.id, otherDraft.id);
  const writes = post.mock.callCount();
  await assert.rejects(session.authorize(review.id, undefined, undefined, () => {
    void session.close();
  }), error => {
    assert.equal(error, session.signal.reason);
    return assertCancellation(error);
  });
  assert.equal(approvals.mock.callCount(), 0);
  assert.equal(post.mock.callCount(), writes);
});

test('a failed storage checkpoint can cancel a fresh claim without clearing a reopened approval', async t => {
  const { session, controls, prepare, drafts, otherDraft, approvals, post } = await createClaimFixture(t);
  controls.allowJournal = controls.walletAllowed = true;
  const writes = post.mock.callCount();
  for (const published of [true, false]) {
    if (!published) drafts.delete(otherDraft.id);
    const review = await prepare();
    assert.equal(review.id === otherDraft.id, published);
    await assert.rejects(session.authorize(review.id, undefined, undefined, (operation, active) => {
      session.cancelReview(operation.proposalId);
      active.throwIfAborted();
      assert.fail('The checkpoint should stop with the review');
    }), error => assertCancellation(error, published ? undefined : review.id));
  }
  assert.equal(approvals.mock.callCount(), 0);
  assert.equal(post.mock.callCount(), writes);
});

test('a late check by a custom signer cannot label a signed claim as unsigned', async t => {
  let signed = false, expired = false;
  const { session, controls, prepare, header, drafts, otherDraft, post } =
    await createClaimFixture(t, async function (this: AccountSigner, id, _signal, check) {
      const signature = await this.signCommitment(id);
      signed = true;
      assert.ok(check);
      await check();
      return signature;
    });
  controls.allowJournal = controls.walletAllowed = true;
  drafts.delete(otherDraft.id);
  const writes = post.mock.callCount();
  const offline = new Error('Height unavailable');
  t.mock.method(RpcClient.prototype, 'getBlockHeaderByNumber', async (block?: number) => {
    if (!signed || block !== undefined) return header;
    if (!expired) throw offline;
    return { blockNum: () => header.blockNum() + 100 };
  });
  for (const expiry of [false, true]) {
    expired = expiry;
    signed = false;
    const review = await prepare();
    await assert.rejects(session.authorize(review.id), error => {
      if (!expired) return error === offline;
      assert.ok(error instanceof ReviewExpiredError);
      assert.ok(!('unsignedProposalId' in error));
      return true;
    });
    assert.ok(signed);
    assert.equal(post.mock.callCount(), writes);
    session.cancelReview(review.id);
  }
});

test('a later refusal, outage or expiry cannot clear an earlier lost signer reply', async t => {
  const { session, controls, prepare, header, drafts, otherDraft, approvals, post, device } = await createClaimFixture(t);
  controls.allowJournal = controls.walletAllowed = true;
  drafts.delete(otherDraft.id);
  const writes = post.mock.callCount();
  const lost = new Error('Lost wallet reply');
  const offline = new Error('Height unavailable');
  let unavailable = false, tip = header.blockNum();
  t.mock.method(RpcClient.prototype, 'getBlockHeaderByNumber', async (block?: number) => {
    if (block !== undefined) return header;
    if (unavailable) throw offline;
    return tip === header.blockNum() ? header : { blockNum: () => tip };
  });
  const review = await prepare();
  assert.ok(review.expiresAt !== undefined);
  approvals.mock.mockImplementationOnce(async () => { throw lost; });
  await assert.rejects(session.authorize(review.id), error => error === lost);

  const refused = new WalletRequestError('wallet_request_rejected', 4001, new Error('Declined'));
  approvals.mock.mockImplementationOnce(async () => { throw refused; });
  await assert.rejects(session.authorize(review.id), error => {
    assert.ok(error instanceof WalletRequestError);
    assert.ok(!(error instanceof SpendingSignatureRejectedError));
    return true;
  });
  t.mock.method(device, 'checkHealth').mock.mockImplementationOnce(async () => { throw offline; });
  await assert.rejects(session.authorize(review.id), error => {
    assert.ok(error instanceof Error && !('unsignedProposalId' in error));
    assert.equal(Reflect.get(error, 'code'), 'rpc_unavailable');
    return true;
  });
  unavailable = true;
  await assert.rejects(session.authorize(review.id), error => error === offline);
  unavailable = false;
  tip = review.expiresAt;
  await assert.rejects(session.authorize(review.id), error => {
    assert.ok(error instanceof ReviewExpiredError);
    assert.ok(!('unsignedProposalId' in error));
    return true;
  });
  assert.equal(approvals.mock.callCount(), 2);
  assert.equal(post.mock.callCount(), writes);
});

test('a failed height read can release only a fresh claim before the spending prompt', async t => {
  const { session, controls, prepare, device, receive, header, drafts, otherDraft, approvals, post,
    accountId, guardianApi, guardian, advance } = await createClaimFixture(t);
  controls.allowJournal = controls.walletAllowed = true;
  const failure = new Error('RPC unavailable');
  const writes = post.mock.callCount();
  let unavailable = false;
  t.mock.method(RpcClient.prototype, 'getBlockHeaderByNumber', async (block?: number) => {
    if (unavailable && block === undefined) throw failure;
    return header;
  });
  for (const published of [true, false]) {
    if (!published) drafts.delete(otherDraft.id);
    const review = await prepare();
    assert.equal(review.id === otherDraft.id, published);
    const attempt = session.authorize(review.id, undefined, undefined, () => { unavailable = true; });
    if (published) await assert.rejects(attempt, error => error === failure);
    else await assert.rejects(attempt, error => {
      assert.ok(error instanceof ReviewPreflightError);
      assert.equal(error.code, 'review_height_unavailable');
      assert.equal(error.unsignedProposalId, review.id);
      assert.equal(error.cause, failure);
      return true;
    });
    assert.equal(approvals.mock.callCount(), 0);
    assert.equal(post.mock.callCount(), writes);
    unavailable = false;
    session.cancelReview(review.id);
  }
  const retry = await prepare();
  const ack = new EcdsaSigner(guardian);
  t.mock.method(guardianApi, 'pushDelta', async (delta: ExecutionDelta) => ({
    accountId, nonce: delta.nonce, ackScheme: 'ecdsa', ackPubkey: ack.publicKey, ackSig: await ack.signCommitment(retry.id),
  }));
  useLocalProver(t, device);
  const before = await device.accounts.getBalance(accountId, receive.faucetId);
  await session.authorize(retry.id);
  await advance(device);
  assert.equal(await device.accounts.getBalance(accountId, receive.faucetId), before + retry.amount);
  assert.equal(approvals.mock.callCount(), 1);
});
