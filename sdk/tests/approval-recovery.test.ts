import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MidenClient, NoteFile, RpcClient } from '@miden-sdk/miden-sdk';
import { EcdsaSigner, GuardianSession, WebCryptoSessionKey } from '@openzeppelin/miden-multisig-client';
import {
  GuardianHttpClient, GuardianHttpError, type DeltaProposalRequest, type ExecutionDelta,
} from '@openzeppelin/guardian-client';
import { MidenPilotWallet } from '@gotty/miden/miden';
import {
  ReviewCanceledError, ReviewExpiredError, ReviewPreflightError, SpendingSignatureRejectedError, WalletRequestError,
} from '@gotty/miden/miden/errors';
import type { OperationHandle } from '../src/miden/operation-recovery/types.ts';
import type { AccountSigner } from '../src/miden/guardian/authority.ts';
import { createGuardianFixture, useLocalProver } from './helpers/swap-fixture.ts';

test('a spending prompt still needs its reservation after the final height check', async t => {
  const { session, controls, maker, pay, approvals, header, post } = await createGuardianFixture(t);
  controls.allowJournal = controls.walletAllowed = true;
  const review = await session.prepareSend({ to: maker.id().toString(), faucetId: pay.faucetId, amount: 7n,
    reusePendingProposal: false });
  let checked = false, lost = false;
  t.mock.method(RpcClient.prototype, 'getBlockHeaderByNumber', async () => {
    if (checked) lost = true;
    return header;
  });
  const failure = new Error('Order lost during the last read');
  const writes = post.mock.callCount();
  await assert.rejects(session.authorize(review.id, undefined, undefined, () => {
    checked = true;
    if (lost) throw failure;
  }), error => error === failure);
  assert.equal(approvals.mock.callCount(), 0);
  assert.equal(post.mock.callCount(), writes);
});

test('expiry after reservation identifies only a fresh, unpublished claim', async t => {
  const { session, controls, chain, device, secondId, receive, header, drafts, otherDraft, approvals, post } =
    await createGuardianFixture(t);
  controls.allowJournal = controls.walletAllowed = true;
  await device.notes.import(NoteFile.fromInputNote((await chain.notes.get(secondId))!.toInputNote()));
  let tip = header.blockNum();
  const writes = post.mock.callCount();
  t.mock.method(RpcClient.prototype, 'getBlockHeaderByNumber', async (block?: number) =>
    block === undefined && tip !== header.blockNum() ? { blockNum: () => tip } : header);
  for (const published of [true, false]) {
    // The fixture starts with a proposal for this input already on Guardian.
    if (!published) drafts.delete(otherDraft.id);
    tip = header.blockNum();
    const review = await session.prepareClaim(secondId, { faucetId: receive.faucetId, confirmDisclosure: async () => true });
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
      return true;
    });
    assert.equal(tip, expiry);
  }
  assert.equal(approvals.mock.callCount(), 0);
  assert.equal(post.mock.callCount(), writes);
});

test('only explicit cancellation of a fresh claim before signer handoff identifies an unsigned proposal', async t => {
  const { session, controls, chain, device, secondId, receive, header, drafts, otherDraft, approvals, post } =
    await createGuardianFixture(t);
  controls.allowJournal = controls.walletAllowed = true;
  await device.notes.import(NoteFile.fromInputNote((await chain.notes.get(secondId))!.toInputNote()));
  const writes = post.mock.callCount();
  let onHeight: (() => void) | undefined;
  t.mock.method(RpcClient.prototype, 'getBlockHeaderByNumber', async (block?: number) => {
    if (block === undefined) onHeight?.();
    return header;
  });
  for (const boundary of ['published', 'fresh', 'caller', 'signer']) {
    if (boundary === 'fresh') drafts.delete(otherDraft.id);
    const review = await session.prepareClaim(secondId, { faucetId: receive.faucetId, confirmDisclosure: async () => true });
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
      assert.ok(error instanceof DOMException);
      assert.equal(error.name, 'AbortError');
      if (boundary === 'fresh') {
        assert.ok(error instanceof ReviewCanceledError);
        assert.equal(error.unsignedProposalId, review.id);
      } else assert.ok(!(error instanceof ReviewCanceledError));
      if (boundary === 'caller') assert.equal(error, controller.signal.reason);
      return true;
    });
    onHeight = undefined;
    assert.ok(reserved);
    assert.equal(approvals.mock.callCount(), Number(boundary === 'signer'));
    assert.equal(post.mock.callCount(), writes);
    session.cancelReview(review.id);
  }
});

test('a late check by a custom signer cannot label a signed claim as unsigned', async t => {
  let signed = false, expired = false;
  const { session, controls, chain, device, secondId, receive, header, drafts, otherDraft, post } =
    await createGuardianFixture(t, async function (this: AccountSigner, id, _signal, check) {
      const signature = await this.signCommitment(id);
      signed = true;
      assert.ok(check);
      await check();
      return signature;
    });
  controls.allowJournal = controls.walletAllowed = true;
  await device.notes.import(NoteFile.fromInputNote((await chain.notes.get(secondId))!.toInputNote()));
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
    const review = await session.prepareClaim(secondId, { faucetId: receive.faucetId, confirmDisclosure: async () => true });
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

test('a later refusal, height failure or expiry cannot clear an earlier lost signer reply', async t => {
  const { session, controls, chain, device, secondId, receive, header, drafts, otherDraft, approvals, post } =
    await createGuardianFixture(t);
  controls.allowJournal = controls.walletAllowed = true;
  await device.notes.import(NoteFile.fromInputNote((await chain.notes.get(secondId))!.toInputNote()));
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
  const review = await session.prepareClaim(secondId, { faucetId: receive.faucetId, confirmDisclosure: async () => true });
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
  const { session, controls, chain, device, secondId, receive, header, drafts, otherDraft, approvals, post,
    accountId, guardianApi, guardian, advance } = await createGuardianFixture(t);
  controls.allowJournal = controls.walletAllowed = true;
  await device.notes.import(NoteFile.fromInputNote((await chain.notes.get(secondId))!.toInputNote()));
  const failure = new Error('RPC unavailable');
  const writes = post.mock.callCount();
  let unavailable = false;
  t.mock.method(RpcClient.prototype, 'getBlockHeaderByNumber', async (block?: number) => {
    if (unavailable && block === undefined) throw failure;
    return header;
  });
  const prepare = () => session.prepareClaim(secondId, { faucetId: receive.faucetId, confirmDisclosure: async () => true });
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

test('each Guardian write still needs its order after the client authenticates the request', async t => {
  const { session, controls, maker, pay, guardianApi, signer, approvals, publishOverHttp, header } = await createGuardianFixture(t);
  controls.allowJournal = controls.walletAllowed = true;
  for (const boundary of ['approval', 'replay', 'height', 'execution'] as const) {
    await t.test(boundary, async t => {
      const preflight = t.mock.method(guardianApi, 'getStateTail');
      const review = await session.prepareSend({ to: maker.id().toString(), faucetId: pay.faucetId, amount: 7n,
        reusePendingProposal: false });
      t.after(() => session.cancelReview(review.id));
      const client = preflight.mock.calls.at(-1)?.this;
      assert.ok(client instanceof GuardianHttpClient);
      const prior = client.getSession();
      const before = approvals.mock.callCount();
      const grant = new GuardianSession(await WebCryptoSessionKey.generate(), signer.commitment,
        Math.floor(Date.now() / 1000) + 3600, 'checkout');
      client.setSession(grant);
      t.after(() => client.setSession(prior));
      if (boundary !== 'execution') t.mock.method(client, 'pushDeltaProposal', publishOverHttp);
      const sign = grant.signRequest.bind(grant);
      const sent: string[] = [];
      let reserved = true;
      const auth = t.mock.method(grant, 'signRequest', async (...args: Parameters<typeof sign>) => {
        const signature = await sign(...args);
        if (boundary !== 'height' && (boundary !== 'replay' || sent.length)) reserved = false;
        return signature;
      });
      if (boundary === 'height') t.mock.method(RpcClient.prototype, 'getBlockHeaderByNumber', async () => {
        if (auth.mock.callCount()) reserved = false;
        return header;
      });
      t.mock.method(globalThis, 'fetch', async (url: RequestInfo | URL) => {
        sent.push(new URL(String(url)).pathname);
        if (boundary === 'replay' && sent.length === 1) return Response.json({
          code: 'authentication_replay', message: 'Use a fresh timestamp', meta: { retryable: false },
        }, { status: 401 });
        return Response.json({ code: 'invalid_request', message: 'Unexpected write' }, { status: 400 });
      });
      const lost = new Error('The checkout no longer holds the order');
      const error = await session.authorize(review.id, undefined, undefined, handle => {
        assert.deepEqual(handle, review.operation);
        if (!reserved) throw lost;
      }).catch(error => error);
      assert.equal(auth.mock.callCount(), boundary === 'replay' ? 2 : 1);
      assert.deepEqual(sent, boundary === 'replay' ? ['/delta/proposal'] : []);
      assert.equal(error, lost);
      assert.equal(approvals.mock.callCount(), before + 1);
    });
  }
});

test('a rate limit cannot resolve an earlier lost approval response or trigger another signature', async t => {
  const { session, controls, maker, pay, guardianApi, approvals, device, accountId, guardian, post, advance } =
    await createGuardianFixture(t);
  controls.allowJournal = controls.walletAllowed = true;
  const payment = { to: maker.id().toString(), faucetId: pay.faucetId, amount: 7n };
  const limited = new GuardianHttpError(429, 'Too Many Requests', JSON.stringify({
    code: 'rate_limit_exceeded', message: 'Try later', meta: { retryable: true },
  }));
  const lookup = t.mock.method(guardianApi, 'getDeltaProposal');
  // A rate limit on the first write is a refusal of that request. No reconciliation is needed.
  const refused = await session.prepareSend(payment);
  post.mock.mockImplementationOnce(async () => { throw limited; });
  await assert.rejects(session.authorize(refused.id), error => error === limited);
  await assert.rejects(session.resumeSignedApproval(refused.id), /no retained signed approval/i);
  assert.equal(lookup.mock.callCount(), 0);
  session.cancelReview(refused.id);

  const review = await session.prepareSend(payment);
  const before = post.mock.callCount();
  const unknown = { code: 'approval_publication_unknown', proposalId: review.id };
  post.mock.mockImplementationOnce(async () => { throw new Error('Connection interrupted before delivery'); });
  lookup.mock.mockImplementationOnce(async () => { throw limited; });
  await assert.rejects(session.authorize(review.id), unknown);
  lookup.mock.mockImplementationOnce(async () => { throw new GuardianHttpError(429, 'Too Many Requests', ''); });
  await assert.rejects(session.resumeSignedApproval(review.id), unknown);
  assert.equal(post.mock.callCount(), before + 1);
  post.mock.mockImplementationOnce(async () => { throw limited; });
  await assert.rejects(session.resumeSignedApproval(review.id), unknown);
  assert.equal(lookup.mock.callCount(), 3);
  assert.equal(post.mock.callCount(), before + 2);

  const ack = new EcdsaSigner(guardian);
  t.mock.method(guardianApi, 'pushDelta', async (delta: ExecutionDelta) => ({
    accountId, nonce: delta.nonce, ackScheme: 'ecdsa', ackPubkey: ack.publicKey, ackSig: await ack.signCommitment(review.id),
  }));
  useLocalProver(t, device);
  const balance = await device.accounts.getBalance(accountId, pay.faucetId);
  await session.resumeSignedApproval(review.id);
  await advance(device);
  assert.equal(await device.accounts.getBalance(accountId, pay.faucetId), balance - payment.amount);
  assert.deepEqual(approvals.mock.calls.map(call => call.arguments[0]), [refused.id, review.id]);
  const sent = post.mock.calls.slice(before).map(call => call.arguments[0]);
  assert.deepEqual(sent, [sent[0], sent[0], sent[0]]);
});

test('a different preparation cannot displace the only copy of an unpublished signature', async t => {
  for (const action of ['claim', 'fill', 'offer']) {
    await t.test(action, async t => {
      const { session, controls, maker, pay, receive, guardianApi, approvals, full, noteId, drafts, chain, device, secondId,
        accountId, guardian, post, advance } = await createGuardianFixture(t);
      await device.notes.import(NoteFile.fromInputNote((await chain.notes.get(secondId))!.toInputNote()));
      controls.allowJournal = controls.walletAllowed = true;
      const original = await session.prepareSend({ to: maker.id().toString(), faucetId: pay.faucetId, amount: 7n });
      post.mock.mockImplementationOnce(async () => { throw new Error('Connection interrupted before delivery'); });
      await assert.rejects(session.authorize(original.id), { code: 'approval_publication_unknown', proposalId: original.id });
      assert.equal(drafts.has(original.id), false);
      const confirmDisclosure = () => assert.fail('Reject the conflicting review before disclosure');
      const preparing = action === 'claim' ? session.prepareClaim(secondId, { faucetId: receive.faucetId, confirmDisclosure })
        : action === 'fill' ? session.prepareSwapFill({ noteId, noteBytes: full, confirmDisclosure })
        : session.prepareSwapOffer({ offer: pay, request: receive, confirmDisclosure, saveOfferFiles: async () => {} });
      await assert.rejects(preparing, { code: 'account_busy', message: /resume.*cancel/i });
      const ack = new EcdsaSigner(guardian);
      t.mock.method(guardianApi, 'pushDelta', async (delta: ExecutionDelta) => ({
        accountId, nonce: delta.nonce, ackScheme: 'ecdsa', ackPubkey: ack.publicKey, ackSig: await ack.signCommitment(original.id),
      }));
      useLocalProver(t, device);
      const before = await device.accounts.getBalance(accountId, pay.faucetId);
      await session.resumeSignedApproval(original.id);
      await advance(device);
      assert.equal(await device.accounts.getBalance(accountId, pay.faucetId), before - 7n);
      assert.ok(drafts.has(original.id));
      assert.equal(approvals.mock.callCount(), 1);
      assert.deepEqual(post.mock.calls.at(-1)?.arguments[0], post.mock.calls.at(-2)?.arguments[0]);
    });
  }
});

test('approval recovery rechecks the account on the issuing device', async t => {
  const {
    accountFile, accountId, advance, approvals, chain, controls, drafts, full, guardian, guardianApi, header,
    listings, maker, network, noteId, openDevice, owner, pay, post, publishOverHttp, put, session, signer,
  } = await createGuardianFixture(t);
  controls.walletAllowed = true;

  for (const [boundary, amount] of [
    ['absent on recovery', 8n], ['absent and still valid', 9n],
    ['concurrent unsigned proposal', 8n], ['expired during account preflight', 10n], ['revoked during recovery POST', 11n],
    ['height unavailable after signing', 12n],
  ] as const) {
    await t.test(`authorization rechecks the account after a delayed Guardian response: ${boundary}`, async t => {
      const freshDevice = await openDevice(chain, accountFile);
      t.mock.method(MidenClient, 'create', async () => freshDevice);
      const execute = t.mock.method(guardianApi, 'pushDelta', async () => { throw new Error('Unexpected request to execute the proposal'); });
      const handles: OperationHandle[] = [];
      const wallet = await MidenPilotWallet.open({ ...network, tokenId: (await freshDevice.feeFaucetId()).toString() },
        signer, () => {}, () => {}, { onOperationUpdate: handle => { handles.push(handle); } });
      t.after(() => wallet.close());
      const review = await wallet.prepareSend({ to: maker.id().toString(), faucetId: pay.faucetId, amount });
      const signedBefore = approvals.mock.callCount();
      const putBefore = put.mock.callCount();
      async function expireReview() {
        assert.ok(review.expiresAt !== undefined);
        while (await freshDevice.getSyncHeight() < review.expiresAt) await advance(freshDevice);
      }
      if (boundary === 'expired during account preflight' || boundary === 'height unavailable after signing') {
        const unavailable = new Error('Height read failed after signing');
        const createsBefore = post.mock.callCount();
        const stateTail = guardianApi.getStateTail;
        t.mock.method(guardianApi, 'getStateTail', async function (this: GuardianHttpClient, id: string) {
          const tail = await stateTail.call(this, id);
          if (boundary === 'expired during account preflight' && approvals.mock.callCount() > signedBefore) await expireReview();
          return tail;
        });
        t.mock.method(RpcClient.prototype, 'getBlockHeaderByNumber', async (block?: number) => {
          if (block !== undefined) return header;
          if (boundary === 'height unavailable after signing' && approvals.mock.callCount() > signedBefore) throw unavailable;
          const height = await freshDevice.getSyncHeight();
          return { blockNum: () => height };
        });
        const result = await wallet.authorize(review.id).catch(error => error);
        assert.equal(post.mock.callCount(), createsBefore);
        if (boundary === 'height unavailable after signing') assert.equal(result, unavailable);
        else {
          assert.match(result.message, /review expired/i);
          assert.equal(result.code, 'review_expired');
        }
        assert.ok(!('unsignedProposalId' in result));
        assert.equal(approvals.mock.callCount(), signedBefore + 1);
      } else if (boundary !== 'concurrent unsigned proposal') {
        const send = t.mock.method(guardianApi, 'pushDeltaProposal');
        send.mock.mockImplementationOnce(async () => { throw new Error('Connection lost'); });
        let haveReservation = false;
        if (boundary === 'absent and still valid') {
          await assert.rejects(wallet.authorize(review.id, undefined, undefined, () => {
            if (!haveReservation) throw new Error('Order reservation unavailable');
          }), /Order reservation unavailable/);
          assert.equal(approvals.mock.callCount(), signedBefore);
          assert.equal(send.mock.callCount(), 0);
          haveReservation = true;
        }
        await assert.rejects(wallet.authorize(review.id), { code: 'approval_publication_unknown', proposalId: review.id });
        if (boundary === 'absent on recovery') {
          const get = guardianApi.getDeltaProposal;
          t.mock.method(guardianApi, 'getDeltaProposal', async function (this: GuardianHttpClient, account: string, id: string) {
            assert.equal(id, review.id);
            await expireReview();
            return get.call(this, account, id);
          });
          await assert.rejects(wallet.resumeSignedApproval(review.id), /review expired/i);
          assert.equal(send.mock.callCount(), 1);
        } else if (boundary === 'revoked during recovery POST') {
          const operation = new AbortController();
          const grant = new GuardianSession(await WebCryptoSessionKey.generate(), signer.commitment,
            Math.floor(Date.now() / 1000) + 3600, 'checkout');
          const sign = grant.signRequest.bind(grant);
          const signed = t.mock.method(grant, 'signRequest', async (...args: Parameters<typeof sign>) => {
            const signature = await sign(...args);
            operation.abort();
            return signature;
          });
          send.mock.mockImplementationOnce(async function (this: GuardianHttpClient, request: DeltaProposalRequest) {
            this.setSession(grant);
            return publishOverHttp.call(this, request);
          });
          const transport = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected HTTP POST'); });
          await assert.rejects(wallet.resumeSignedApproval(review.id, operation.signal), { name: 'AbortError' });
          assert.equal(signed.mock.callCount(), 1);
          assert.equal(transport.mock.callCount(), 0);
        } else {
          // Lose the reservation while the retained signature is being reconciled with Guardian.
          const read = guardianApi.getDeltaProposal;
          const lookup = t.mock.method(guardianApi, 'getDeltaProposal', async function (this: GuardianHttpClient, account: string, id: string) {
            haveReservation = false;
            return read.call(this, account, id);
          });
          await assert.rejects(wallet.resumeSignedApproval(review.id), { code: 'approval_publication_unknown', proposalId: review.id });
          assert.equal(send.mock.callCount(), 1);
          lookup.mock.restore();
          haveReservation = true;
          const ack = new EcdsaSigner(guardian);
          execute.mock.mockImplementation(async (delta: ExecutionDelta) => ({
            accountId, nonce: delta.nonce, ackScheme: 'ecdsa', ackPubkey: ack.publicKey, ackSig: await ack.signCommitment(review.id),
          }));
          useLocalProver(t, freshDevice);
          const balance = await freshDevice.accounts.getBalance(accountId, pay.faucetId);
          await wallet.resumeSignedApproval(review.id);
          await advance(freshDevice);
          assert.equal(await freshDevice.accounts.getBalance(accountId, pay.faucetId), balance - amount);
          assert.deepEqual(handles.filter(handle => !handle.txId), [review.operation, review.operation]);
          assert.equal(handles.at(-1)?.proposalId, review.id);
          assert.ok(handles.at(-1)?.txId);
          assert.equal(send.mock.callCount(), 2);
          const [sent, retried] = send.mock.calls.map(call => JSON.stringify(call.arguments[0]));
          assert.equal(retried, sent);
        }
      } else {
        const create = guardianApi.pushDeltaProposal;
        t.mock.method(guardianApi, 'pushDeltaProposal', async function (this: GuardianHttpClient, request: DeltaProposalRequest) {
          // Guardian returns the unsigned proposal another device published while the wallet was signing.
          const existing = await create.call(this, { ...request, deltaPayload: { ...request.deltaPayload, signatures: [] } });
          controls.acceptsSubmissions = false;
          return existing;
        });
        try { await assert.rejects(wallet.authorize(review.id), { code: 'account_busy' }); }
        finally { controls.acceptsSubmissions = true; }
        // A definitive policy refusal on a subsequent relay keeps Guardian's original code.
        const denied = new GuardianHttpError(403, 'Forbidden', JSON.stringify({
          code: 'GUARDIAN_MODULE_DENIED', message: 'Approval denied', meta: { retryable: false },
        }));
        t.mock.method(guardianApi, 'signDeltaProposal', async () => { throw denied; });
        await assert.rejects(wallet.authorize(review.id), error => error === denied);
        const held = drafts.get(review.id)!.status;
        assert.equal(held.status, 'pending');
        assert.equal(held.cosignerSigs.length, 0);
      }
      assert.equal(put.mock.callCount(), putBefore);
      assert.equal(approvals.mock.callCount() - signedBefore, 1);
    });
  }

  await t.test('signed-only recovery refuses unsigned and replaced reviews and never opens wallet HTTP authentication', async t => {
    const local = await openDevice(chain, accountFile);
    t.mock.method(MidenClient, 'create', async () => local);
    const transport = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected request'); });
    const ownerSigner = new EcdsaSigner(owner);
    const spend = t.mock.method(ownerSigner, 'signCommitment');
    const http = t.mock.method(ownerSigner, 'signRequest');
    const wallet = await MidenPilotWallet.open({ ...network, tokenId: session.tokenId }, ownerSigner, () => {}, () => {});
    t.after(() => wallet.close());
    const payment = { to: maker.id().toString(), faucetId: pay.faucetId, amount: 12n };
    const review = await wallet.prepareSend(payment);
    const absent = /no retained signed approval/i;
    const writesBefore = post.mock.callCount();
    await assert.rejects(wallet.resumeSignedApproval(review.id), absent);
    assert.equal(spend.mock.callCount(), 0);
    assert.equal(post.mock.callCount(), writesBefore);

    controls.loseWriteAndRead = true;
    await assert.rejects(wallet.authorize(review.id), { code: 'approval_publication_unknown', proposalId: review.id });
    await assert.rejects(wallet.prepareSwapFill({ noteId, noteBytes: full, reusePendingProposal: false,
      confirmDisclosure: () => assert.fail('A new order must leave the retained signature available') }), { code: 'account_busy' });
    await assert.rejects(wallet.prepareSend({ ...payment, amount: 13n }), { code: 'account_busy', message: /resume.*cancel/i });
    listings.mock.mockImplementationOnce(async () => []);
    await assert.rejects(wallet.prepareSend(payment), { code: 'account_busy', message: /resume.*cancel/i });
    // Reopening the exact published ID creates a different in-memory review.
    assert.equal((await wallet.prepareSend(payment)).id, review.id);
    await assert.rejects(wallet.resumeSignedApproval(review.id), absent);
    assert.equal(spend.mock.callCount(), 1);
    assert.equal(post.mock.callCount(), writesBefore + 1);

    const retry = await wallet.prepareSend({ ...payment, reusePendingProposal: false });
    const write = t.mock.method(guardianApi, 'pushDeltaProposal');
    write.mock.mockImplementationOnce(async () => { throw new Error('Connection interrupted before delivery'); });
    await assert.rejects(wallet.authorize(retry.id), { code: 'approval_publication_unknown', proposalId: retry.id });
    const httpBefore = http.mock.callCount();
    const ack = t.mock.method(guardianApi, 'pushDelta');
    // The fixture has no delegated grant. The real Guardian client would request wallet HTTP authentication for this ACK.
    await assert.rejects(wallet.resumeSignedApproval(retry.id), /fresh Guardian authorization/i);
    assert.equal(ack.mock.callCount(), 1);
    assert.equal(http.mock.callCount(), httpBefore);
    assert.equal(transport.mock.callCount(), 0);
    assert.equal(spend.mock.callCount(), 2);
    assert.equal(write.mock.callCount(), 2);
    assert.deepEqual(write.mock.calls[0].arguments[0], write.mock.calls[1].arguments[0]);
    await assert.rejects(wallet.resumeSignedApproval(retry.id), absent);
  });
});
