import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { bytesToHex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import {
  AccountId, FetchedNote, MidenClient, RpcClient, TransactionSummary, Word, type NoteId,
} from '@miden-sdk/miden-sdk';
import { EcdsaSigner, GuardianSession, WebCryptoSessionKey } from '@openzeppelin/miden-multisig-client';
import { GuardianHttpClient, type DeltaProposalRequest, type ExecutionDelta } from '@openzeppelin/guardian-client';
import { connectMiden, fromEip1193, fromTypedDataSigner, type MidenSession } from '@gotty/miden';
import type { OperationHandle } from '../src/miden/operation-recovery/types.ts';
import { createGuardianFixture } from './helpers/guardian-fixture.ts';
import { useLocalProver } from './helpers/native-execution.ts';

test('a public EVM session reviews recallable funding and refuses recovery when the recipient wins', async t => {
  const {
    accountFile, accountId, advance, chain, controls, drafts, guardian, guardianApi, listings, network, now,
    openDevice, otherToken, owner, post, publishOverHttp, put, request, requestedToken, state, taker,
  } = await createGuardianFixture(t);

  const transport = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected network request'); });
  const ledger = await openDevice(chain, accountFile), issuer = requestedToken.id();
  // The JS MockChain has a fixed fee-asset ID without an issuing account and charges zero fees.
  // Report this fixture’s minted token as the configured asset. Its balances, notes and inclusions run in the VM.
  t.mock.method(ledger, 'feeFaucetId', async () => issuer);
  const create = t.mock.method(MidenClient, 'create', async () => ledger);
  const signer = privateKeyToAccount(bytesToHex(owner.serialize().subarray(1)));
  const prompts: string[] = [], handles: OperationHandle[] = [];
  let duringAccountRead: (() => Promise<void>) | undefined;
  const wallet = fromEip1193({ address: signer.address, provider: { async request(request) {
    if (request.method === 'eth_accounts') {
      const hook = duringAccountRead;
      duringAccountRead = undefined;
      await hook?.();
      return [signer.address];
    }
    const [address, payload] = request.params;
    assert.equal(address.toLowerCase(), signer.address.toLowerCase());
    const data = JSON.parse(payload);
    prompts.push(data.primaryType);
    return signer.signTypedData(data);
  } } });
  const open = (source = wallet) => connectMiden({ wallet: source, signal: new AbortController().signal, network: { ...network, tokenId: issuer.toString() },
    onOperationUpdate: handle => { handles.push(handle); } });
  const first = await open();
  t.after(() => first.close());
  const recipient = (await ledger.accounts.create()).id(), amount = 5n;
  const anchor = (await ledger.transactions.captureAnchor(request)).blockHeader();
  const height = anchor.blockNum() + 8, to = recipient.toString();
  const rpc = RpcClient.prototype;
  const headers = new Map([[anchor.blockNum(), anchor]]);
  let tip = anchor;
  const preflight = t.mock.method(guardianApi, 'getStateTail');
  const blockReads = t.mock.method(rpc, 'getBlockHeaderByNumber', async (height?: number) => {
    if (height === undefined) return tip;
    const header = headers.get(height);
    assert.ok(header);
    return header;
  });
  async function mine() {
    await advance(ledger);
    tip = (await ledger.transactions.captureAnchor(request)).blockHeader();
    headers.set(tip.blockNum(), tip);
  }
  // Exercise options exactly as a JavaScript app can pass them. Cancel any erroneously returned review so both calls run.
  const invalid = [
    [first.prepareSend, { to, amount, reclaimAtBlock: height, reusePendingProposal: false }, /Use prepareRecallableSend/],
    [first.prepareRecallableSend, { to, amount, reclaimAtBlock: height, visibility: 'private', faucetId: otherToken.id().toString() },
      /prepareRecallableSend accepts only/],
  ] as const;
  const invalidResults: (true | string)[] = [];
  const reviewIO = () => [blockReads.mock.callCount(), preflight.mock.callCount(), listings.mock.callCount(), post.mock.callCount(), prompts.length];
  const before = reviewIO();
  for (const [prepare, options, expected] of invalid) {
    try {
      const review = await Reflect.apply(prepare, first, [options]);
      first.cancelReview(review.id);
      invalidResults.push('returned a payment review');
    } catch (error) {
      const message = (error as Error).message;
      invalidResults.push(expected.test(message) || message);
    }
  }
  assert.deepEqual(invalidResults, [true, true], 'Both incompatible payment option shapes must be rejected at entry.');
  assert.deepEqual(reviewIO(), before);

  await t.test('a getter, non-enumerable property or symbol cannot change the stated payment terms', async () => {
    let getterReads = 0;
    const start = reviewIO();
    const terms = { to, amount, reclaimAtBlock: height };
    const inputs: object[] = [];
    for (const [key, value] of [['visibility', 'private'], ['faucetId', otherToken.id().toString()]] as const) {
      const descriptor = { get() { getterReads++; return value; } };
      inputs.push(Object.assign(Object.create(Object.defineProperty({}, key, descriptor)), terms));
      inputs.push(Object.defineProperty({ ...terms }, key, descriptor));
    }
    inputs.push(Object.defineProperty({ ...terms }, Symbol('visibility'), { value: 'private' }));
    const accepted: number[] = [];
    for (const [index, options] of inputs.entries()) {
      try {
        const review = await Reflect.apply(first.prepareRecallableSend, first, [options]);
        accepted.push(index);
        first.cancelReview(review.id);
      } catch (error) { assert.match((error as Error).message, /options|terms|accepts only/i); }
    }
    assert.deepEqual(accepted, []);
    assert.equal(getterReads, 0);
    assert.deepEqual(reviewIO(), start);
  });

  const ordinary = { to, amount, reusePendingProposal: false } as const;
  async function checkReservation(session: MidenSession, prepare: () => Promise<{ id: string }>) {
    const reserved = await prepare();
    let unexpected: { id: string } | undefined, outcome: unknown;
    try { unexpected = await session.prepareSend(ordinary); } catch (error) { outcome = error; }
    try { await assert.rejects(prepare, { code: 'account_busy' }); }
    finally { session.cancelReview(unexpected?.id ?? reserved.id); }
    const released = await session.prepareSend(ordinary);
    session.cancelReview(released.id);
    assert.notEqual(released.id, reserved.id);
    assert.equal((outcome as { code?: string } | undefined)?.code, 'account_busy', 'An ordinary send replaced the live review');
  }
  await t.test('a funding review reserves the session until canceled', () =>
    checkReservation(first, () => first.prepareRecallableSend({ to, amount, reclaimAtBlock: height })));

  await t.test('a delayed connector respects the selected review and its approval expiry', async t => {
    const opening = await ledger.accounts.export(taker.id());
    const clock = await openDevice(ledger, opening);
    await advance(clock);
    const nextBlock = (await clock.transactions.captureAnchor(request)).blockHeader();
    function gate<T = void>() {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>(done => { resolve = done; });
      return { promise, resolve };
    }
    for (const ending of ['cancellation', 'signature return'] as const) {
      await t.test(`a retained or in-flight connector check expires on ${ending} and preserves the next review`, async sub => {
        const local = await openDevice(ledger, opening);
        sub.mock.method(local, 'feeFaucetId', async () => issuer);
        sub.mock.method(MidenClient, 'create', async () => local);
        const connected = gate<() => Promise<void>>(), finishSign = gate();
        let spendPrompts = 0;
        const host = fromTypedDataSigner({ address: signer.address, async signTypedData(data, active, beforePrompt) {
          if (data.primaryType === 'MidenTransaction') {
            assert.ok(beforePrompt);
            connected.resolve(beforePrompt);
            await finishSign.promise;
            active.throwIfAborted();
            spendPrompts++;
          }
          return signer.signTypedData(data);
        } });
        const payer = await open(host);
        sub.after(() => payer.close());
        const firstReview = await payer.prepareRecallableSend({ to, amount, reclaimAtBlock: nextBlock.blockNum() });
        const signed = payer.authorize(firstReview.id);
        const check = await Promise.race([connected.promise, signed.then(() => assert.fail('The connector did not receive a preflight'))]);
        const reading = gate(), finishRead = gate();
        let stallNextTip = true;
        const reads = sub.mock.method(rpc, 'getBlockHeaderByNumber', async (block?: number) => {
          if (stallNextTip && block === undefined) {
            stallNextTip = false;
            reading.resolve();
            await finishRead.promise;
            return nextBlock;
          }
          return blockReads(block);
        });
        const probe = () => Promise.resolve().then(check).then(() => 'accepted', (error: Error) => error.name);
        const pending = probe();
        await Promise.race([reading.promise, pending.then(result => assert.fail(`The active preflight ended before its RPC read: ${result}`))]);
        try {
          if (ending === 'signature return') {
            // Guardian retains the real signature, leaving A available for reconciliation in this session.
            controls.loseWriteAndRead = true;
            finishSign.resolve();
            await assert.rejects(signed, { code: 'approval_publication_unknown', proposalId: firstReview.id });
          } else {
            payer.cancelReview(firstReview.id);
            await assert.rejects(signed, { name: 'AbortError' });
          }
          const atEnd = reads.mock.callCount();
          const ended = await probe(); // In the successful connector case A is still the selected review.
          const readsAfterEnd = reads.mock.callCount() - atEnd;
          payer.cancelReview(firstReview.id);
          const next = await payer.prepareRecallableSend({ to, amount, reclaimAtBlock: height });
          const observed = () => [reads.mock.callCount(), preflight.mock.callCount(), listings.mock.callCount(),
            spendPrompts, post.mock.callCount(), put.mock.callCount()];
          const beforeLate = observed();
          const afterReplacement = await probe();
          finishRead.resolve(); // A's outstanding RPC returns a real block at its recovery height.
          const outstanding = await pending;
          await new Promise<void>(resolve => setImmediate(resolve));
          const afterLate = observed();
          const verified = new Error('Review B has reached its checkpoint');
          const selected = await payer.authorize(next.id, undefined, undefined, operation => {
            assert.equal(operation.proposalId, next.id);
            throw verified;
          }).then(() => false, (error: unknown) => error === verified);
          payer.cancelReview(next.id);
          assert.deepEqual({ ended, readsAfterEnd, afterReplacement, outstanding, afterLate, selected, spendPrompts },
            { ended: 'AbortError', readsAfterEnd: 0, afterReplacement: 'AbortError', outstanding: 'AbortError',
              afterLate: beforeLate, selected: true, spendPrompts: ending === 'signature return' ? 1 : 0 });
        } finally { finishRead.resolve(); finishSign.resolve(); }
      });
    }
    // The payer still sees the reviewed anchor locally while the RPC can report the actual expiry header.
    const longHeight = anchor.blockNum() + 64;
    const recallable = () => first.prepareRecallableSend({ to, amount, reclaimAtBlock: longHeight });
    const initial = await recallable();
    first.cancelReview(initial.id);
    for (let block = nextBlock.blockNum(); block < initial.expiresAt; block++) await clock.proveBlock();
    await clock.syncChain();
    const expiry = (await clock.transactions.captureAnchor(request)).blockHeader();
    assert.equal(expiry.blockNum(), initial.expiresAt);
    assert.ok(expiry.blockNum() < longHeight);
    for (const [payment, boundary, prepare] of [
      ['ordinary', 'eth_accounts', () => first.prepareSend(ordinary)],
      ['recallable', 'eth_accounts', recallable],
      ['recallable', 'final host checkpoint', recallable],
    ] as const) {
      await t.test(`the ${payment} payment review expires during ${boundary}`, async sub => {
        const review = await prepare();
        assert.equal(review.expiresAt, expiry.blockNum());
        const spendPrompts = () => prompts.filter(kind => kind === 'MidenTransaction').length;
        const signed = spendPrompts(), relayed = put.mock.callCount();
        let observed = anchor, refreshedAfterSignature = false;
        sub.mock.method(rpc, 'getBlockHeaderByNumber', async (block?: number) => {
          if (block !== undefined) return blockReads(block);
          if (spendPrompts() > signed) refreshedAfterSignature = true;
          return observed;
        });
        const publication = sub.mock.method(guardianApi, 'pushDeltaProposal', async () => {
          throw new Error('An expired approval reached Guardian');
        });
        const reachExpiry = async () => { observed = expiry; };
        if (boundary === 'eth_accounts') duringAccountRead = reachExpiry;
        try {
          const checkpoint = async () => { if (refreshedAfterSignature) await reachExpiry(); };
          const approval = boundary === 'final host checkpoint'
            ? first.authorize(review.id, undefined, undefined, checkpoint) : first.authorize(review.id);
          const outcome = await approval.then(() => '', (error: Error) => error.message);
          assert.equal(observed.blockNum(), review.expiresAt);
          assert.deepEqual({ expired: /review expired/i.test(outcome), prompts: spendPrompts() - signed,
            published: publication.mock.callCount(), relayed: put.mock.callCount() - relayed },
            { expired: true, prompts: boundary === 'eth_accounts' ? 0 : 1, published: 0, relayed: 0 });
        } finally { duringAccountRead = undefined; first.cancelReview(review.id); }
      });
    }
  });

  for (const boundary of ['host checkpoint', 'eth_accounts'] as const) {
    await t.test(`funding reaches the reclaim height during ${boundary} before the wallet prompt`, async () => {
      const deadline = tip.blockNum() + 1;
      const review = await first.prepareRecallableSend({ to, amount, reclaimAtBlock: deadline });
      const writes = () => [prompts.filter(kind => kind === 'MidenTransaction').length, post.mock.callCount(), put.mock.callCount()];
      const previous = writes();
      const reachDeadline = async () => { if (tip.blockNum() < deadline) await mine(); };
      if (boundary === 'eth_accounts') duringAccountRead = reachDeadline;
      try {
        await assert.rejects(first.authorize(review.id, undefined, undefined, boundary === 'host checkpoint' ? reachDeadline : undefined),
          { code: 'recovery_block_reached', message: /recovery block/i });
        assert.equal(tip.blockNum(), deadline);
        assert.deepEqual(writes(), previous, 'No spend prompt or signed publication may be dispatched from H onward');
      } finally {
        duringAccountRead = undefined;
        first.cancelReview(review.id);
      }
    });
  }
  await t.test('a funding signature collected before H cannot be published after its host check reaches H', async () => {
    const deadline = tip.blockNum() + 1;
    const review = await first.prepareRecallableSend({ to, amount, reclaimAtBlock: deadline });
    const spendPrompts = () => prompts.filter(kind => kind === 'MidenTransaction').length;
    const signed = spendPrompts(), published = post.mock.callCount(), relayed = put.mock.callCount();
    try {
      await assert.rejects(first.authorize(review.id, undefined, undefined, async () => {
        if (spendPrompts() > signed && tip.blockNum() < deadline) await mine();
      }), /recovery block|reclaim height/i);
      assert.equal(tip.blockNum(), deadline);
      assert.deepEqual([spendPrompts(), post.mock.callCount(), put.mock.callCount()], [signed + 1, published, relayed]);
    } finally { first.cancelReview(review.id); }
  });
  async function useFundingTransport(sub: TestContext, receive: (body: string) => Response | Promise<Response>,
    afterSign?: () => void | Promise<void>) {
    const client = preflight.mock.calls.at(-1)?.this;
    assert.ok(client instanceof GuardianHttpClient);
    const prior = client.getSession();
    const grant = new GuardianSession(await WebCryptoSessionKey.generate(), new EcdsaSigner(owner).commitment,
      Math.floor(Date.now() / 1000) + 3600, 'funding');
    client.setSession(grant);
    sub.after(() => client.setSession(prior));
    const sign = grant.signRequest.bind(grant);
    const signing = sub.mock.method(grant, 'signRequest', async (...args: Parameters<typeof sign>) => {
      const signature = await sign(...args);
      await afterSign?.();
      return signature;
    });
    sub.mock.method(globalThis, 'fetch', async (url: RequestInfo | URL, init?: RequestInit) => {
      assert.equal(new URL(String(url)).pathname, '/delta/proposal');
      assert.equal(init?.method, 'POST');
      assert.equal(new Headers(init?.headers).get('x-pubkey'), grant.publicKey);
      assert.ok(typeof init?.body === 'string');
      return receive(init.body);
    });
    sub.mock.method(client, 'pushDeltaProposal', async (request: DeltaProposalRequest) => {
      const saved = await publishOverHttp.call(client, request);
      drafts.set(saved.commitment, saved.delta);
      return saved;
    });
    return signing;
  }
  const authenticationReplay = () => Response.json({
    code: 'authentication_replay', message: 'Use a fresh timestamp', meta: { retryable: false },
  }, { status: 401 });
  for (const boundary of ['authorization is canceled during signing', 'H is reached during signing', 'H is reached before a retry'] as const) {
    await t.test(`Guardian withholds funding when ${boundary}`, async sub => {
      const deadline = tip.blockNum() + 1, operation = new AbortController();
      const review = await first.prepareRecallableSend({ to, amount, reclaimAtBlock: deadline });
      sub.after(() => first.cancelReview(review.id));
      const deliveries: number[] = [];
      const signing = await useFundingTransport(sub, async () => {
        deliveries.push(tip.blockNum());
        if (boundary === 'H is reached before a retry' && deliveries.length === 1) {
          await mine();
          return authenticationReplay();
        }
        return Response.json({ code: 'invalid_request', message: 'Unexpected delivery', meta: { retryable: false } }, { status: 400 });
      }, async () => {
        if (boundary === 'authorization is canceled during signing') operation.abort();
        if (boundary === 'H is reached during signing') await mine();
      });
      const error = await first.authorize(review.id, operation.signal).then(() => undefined, error => error);
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.ok(signing.mock.callCount() > 0, 'The official client started request authentication');
      assert.deepEqual(deliveries, boundary === 'H is reached before a retry' ? [deadline - 1] : []);
      if (boundary === 'authorization is canceled during signing') assert.equal(error?.name, 'AbortError');
      else assert.match(error?.message ?? '', /recovery block|reclaim height/i);
    });
  }
  const ack = new EcdsaSigner(guardian);
  const acknowledgements = t.mock.method(guardianApi, 'pushDelta', async (delta: ExecutionDelta) => {
    const summary = TransactionSummary.deserialize(Buffer.from(delta.deltaPayload.data, 'base64'));
    return { accountId, nonce: delta.nonce, ackScheme: 'ecdsa', ackPubkey: ack.publicKey,
      ackSig: await ack.signCommitment(summary.toCommitment().toHex()) };
  });
  await t.test('an approval already stored by Guardian can fund the original note after H without another signature', async sub => {
    const fork = await openDevice(ledger, await ledger.accounts.export(taker.id()));
    sub.mock.method(fork, 'feeFaucetId', async () => issuer);
    create.mock.mockImplementation(async () => fork);
    sub.after(() => { create.mock.mockImplementation(async () => ledger); });
    const payer = await open();
    sub.after(() => payer.close());
    useLocalProver(sub, fork);
    const deadline = tip.blockNum() + 1;
    const original = await payer.prepareRecallableSend({ to, amount, reclaimAtBlock: deadline });
    controls.loseWriteAndRead = true;
    await assert.rejects(payer.authorize(original.id), { code: 'approval_publication_unknown', proposalId: original.id });
    const originalApproval = drafts.get(original.id)!.status;
    assert.ok(originalApproval.status === 'pending' && originalApproval.cosignerSigs.length === 1);
    const writes = () => [prompts.length, post.mock.callCount(), put.mock.callCount()];
    const delivered = writes();
    await mine();
    await advance(fork);
    assert.equal(await fork.getSyncHeight(), deadline);
    await payer.resumeSignedApproval(original.id);
    await advance(fork);
    const saved = handles.at(-1)!;
    const included = (await fork.transactions.list()).find(row => row.id().toHex() === saved.txId)!;
    assert.equal(saved.proposalId, original.id);
    assert.ok(included.transactionStatus().getBlockNum()! > deadline);
    assert.ok(included.outputNotes().notes().some(output => output.id().toString() === original.noteId));
    assert.deepEqual(writes(), delivered);
  });
  const priorFundingPrompts = prompts.filter(kind => kind === 'MidenTransaction').length;
  const funding = await first.prepareRecallableSend({ to, amount, reclaimAtBlock: height });
  const common = { senderId: accountId, recipientId: to, amount, faucetId: issuer.toString(), reclaimAtBlock: height,
    visibility: 'public', feeFaucetId: issuer.toString(), fee: 0n };
  const payment = (review: typeof funding | Awaited<ReturnType<typeof first.prepareRecall>>) => ({
    senderId: review.senderId, recipientId: review.recipientId, amount: review.amount, faucetId: review.faucetId,
    reclaimAtBlock: review.reclaimAtBlock, visibility: review.visibility, feeFaucetId: review.feeFaucetId, fee: review.fee,
  });
  assert.deepEqual(payment(funding), common);
  assert.equal(funding.kind, 'send');
  assert.equal(AccountId.fromBech32(funding.recipient).toString(), to);
  assert.equal(funding.id, funding.operation.proposalId);
  assert.equal(funding.expiresAt, tip.blockNum() + 32);
  useLocalProver(t, ledger);
  await t.test('a current approval funds the note after Guardian retries authentication', async sub => {
    const received: string[] = [];
    const signing = await useFundingTransport(sub, rawBody => {
      const body = JSON.parse(rawBody), payload = body.delta_payload;
      const summary = TransactionSummary.deserialize(Buffer.from(payload.tx_summary.data, 'base64'));
      received.push(summary.toCommitment().toHex());
      if (received.length === 1) return authenticationReplay();
      const [approval] = payload.signatures;
      return Response.json({ commitment: funding.id, delta: { ...body, prev_commitment: payload.base_commitment,
        status: { status: 'pending', timestamp: now, proposer_id: approval.signer_id, cosigner_sigs: [{ ...approval, timestamp: now }] } } });
    });
    await first.authorize(funding.id);
    assert.deepEqual(received, [funding.id, funding.id]);
    assert.equal(signing.mock.callCount(), 2);
  });
  await mine();
  const operation = handles.at(-1)!;
  assert.equal(operation.proposalId, funding.id);
  const funded = (await ledger.transactions.list()).find(tx => tx.id().toHex() === operation.txId)!;
  const included = funded.transactionStatus().getBlockNum()!;
  const record = (await ledger.notes.get(funding.noteId))!, note = record.toNote(), proof = record.inclusionProof()!;
  assert.equal(proof.location().blockNum(), included);
  assert.equal(await ledger.accounts.getBalance(taker.id(), issuer), 100n - amount);
  assert.equal(prompts.filter(kind => kind === 'MidenTransaction').length, priorFundingPrompts + 1);
  while (tip.blockNum() < height) await mine();

  const latest = (await ledger.accounts.get(accountId))!;
  const canonicalState = { ...state, commitment: latest.to_commitment().toHex(),
    stateJson: { data: Buffer.from(latest.serialize()).toString('base64') } };
  t.mock.method(guardianApi, 'getState', async () => canonicalState);
  t.mock.method(guardianApi, 'getStateTail', async () => ({ state: canonicalState, queue: [], acceptsSubmissions: true }));
  t.mock.method(guardianApi, 'getCanonicalNonce', async () => ({ accountId, nonce: Number(latest.nonce().asInt()), commitment: canonicalState.commitment }));
  t.mock.method(guardianApi, 'getDelta', async () => ({ ...drafts.get(funding.id)!, newCommitment: funded.finalAccountState().toHex(),
    status: { status: 'canonical', timestamp: now } }));
  t.mock.method(rpc, 'syncTransactions', async (from: number, to: number) => from <= included && included <= to
    ? [{ id: () => funded.id(), accountId: () => funded.accountId(), blockNum: () => included }] : []);
  t.mock.method(rpc, 'getNotesById', async (ids: NoteId[]) => ids.flatMap(id => id.toString() === funding.noteId
    ? [new FetchedNote(note.id(), note.metadata(), proof, note)] : []));
  let spentAt: number | undefined;
  t.mock.method(rpc, 'getNullifierCommitHeight', async (word: Word, from: number) => {
    assert.deepEqual([word.toHex(), from], [note.nullifier().toHex(), included]);
    return spentAt;
  });
  const device = await openDevice(ledger, await ledger.accounts.export(taker.id()));
  t.mock.method(device, 'feeFaucetId', async () => issuer);
  create.mock.mockImplementation(async () => device);
  const second = await open();
  t.after(() => second.close());
  const broadcast = t.mock.method(device.transactions, 'executeRequest');
  await t.test('unverified recovery retains a failed service read without conflating inconsistent evidence', async sub => {
    const recover = () => second.prepareRecall({ operation, noteId: funding.noteId });
    const service = new Error('Temporary service failure');
    const failed = async () => { throw service; };
    const expected = { code: 'recall_unavailable', reason: 'unverified', cause: service };
    const delta = sub.mock.method(guardianApi, 'getDelta', failed);
    await assert.rejects(recover(), expected);
    delta.mock.restore();
    const read = sub.mock.method(rpc, 'getNotesById', failed);
    await assert.rejects(recover(), expected);
    read.mock.mockImplementation(async () => []);
    await assert.rejects(recover(), error => {
      assert.ok(error instanceof Error && !('cause' in error));
      assert.equal(Reflect.get(error, 'reason'), 'unverified');
      return true;
    });
    assert.equal(broadcast.mock.callCount(), 0);
  });
  await t.test('a recovery review reserves the session until canceled', () =>
    checkReservation(second, () => second.prepareRecall({ operation, noteId: funding.noteId })));
  for (const reason of ['connection lost', 'proxy error', 'inconsistent response', 'canceled'] as const) {
    await t.test('a fresh recall stops at the nullifier read: ' + reason, async sub => {
      const pending = await second.prepareRecall({ operation, noteId: funding.noteId });
      const writes = () => [prompts.length, post.mock.callCount(), put.mock.callCount(), broadcast.mock.callCount()];
      const before = writes();
      // In the WASM client, a 503 from an HTTP proxy is a plain RPC exception without a status code.
      const failure = reason === 'canceled' ? new DOMException('Canceled', 'AbortError')
        : new Error(reason === 'proxy error' ? 'failed to get nullifier commit height: invalid content type: text/plain' : 'RPC connection lost');
      sub.mock.method(rpc, 'getNullifierCommitHeight', async () => {
        if (reason === 'inconsistent response') return -1;
        throw failure;
      });
      try {
        await assert.rejects(second.authorize(pending.id), reason === 'inconsistent response' ? /invalid note consumption block/
          : reason === 'canceled' ? { name: 'AbortError' }
          : { code: 'review_service_unavailable', unsignedProposalId: pending.id, cause: failure });
        assert.deepEqual(writes(), before);
      } finally { second.cancelReview(pending.id); }
    });
  }
  await t.test('a last unspent response after the recall expires cannot prompt or publish', async sub => {
    const pending = await second.prepareRecall({ operation, noteId: funding.noteId });
    const expires = pending.expiresAt;
    assert.ok(expires !== undefined);
    const writes = () => [prompts.length, post.mock.callCount(), put.mock.callCount(), broadcast.mock.callCount()];
    const before = writes();
    let selected = false, expired = false;
    duringAccountRead = async () => { selected = true; };
    sub.mock.method(rpc, 'getNullifierCommitHeight', async () => { if (selected) expired = true; return undefined; });
    const read = rpc.getBlockHeaderByNumber.bind(rpc);
    sub.mock.method(rpc, 'getBlockHeaderByNumber', async (block?: number) =>
      expired && block === undefined ? { blockNum: () => expires } : read(block));
    try {
      await assert.rejects(second.authorize(pending.id), { code: 'review_expired', unsignedProposalId: pending.id });
      assert.equal(expired, true);
      assert.deepEqual(writes(), before);
    } finally { duringAccountRead = undefined; second.cancelReview(pending.id); }
  });
  const recall = await second.prepareRecall({ operation: structuredClone(operation), noteId: funding.noteId });
  assert.deepEqual(payment(recall), common);
  assert.deepEqual([recall.kind, recall.noteId, recall.funding, recall.expiresAt, recall.operation.nonce],
    ['recall', funding.noteId, { txId: funded.id().toHex(), block: included }, height + 32, operation.nonce + 1]);
  assert.equal(recall.id, recall.operation.proposalId);

  const otherDevice = await openDevice(ledger, await ledger.accounts.export(taker.id()));
  t.mock.method(otherDevice, 'feeFaucetId', async () => issuer);
  create.mock.mockImplementation(async () => otherDevice);
  const publisher = await open();
  t.after(() => publisher.close());
  const signed = await publisher.prepareRecall({ operation, noteId: funding.noteId });
  useLocalProver(t, otherDevice);
  const executed = t.mock.method(otherDevice.transactions, 'executeRequest');
  controls.loseWriteAndRead = true; // The Guardian fixture stores the real approval, then loses both responses.
  await assert.rejects(publisher.authorize(signed.id), { code: 'approval_publication_unknown', proposalId: signed.id });
  const recorded = drafts.get(signed.id)!;
  assert.ok(recorded.status.status === 'pending' && recorded.status.cosignerSigs.length === 1);
  assert.equal(TransactionSummary.deserialize(Buffer.from(recorded.deltaPayload.txSummary.data, 'base64')).toCommitment().toHex(), signed.id);

  const rival = await ledger.transactions.consume({ account: recipient, notes: [funding.noteId] });
  await mine();
  spentAt = (await ledger.transactions.list()).find(tx => tx.id().toHex() === rival.txId.toHex())!.transactionStatus().getBlockNum()!;
  assert.equal(await ledger.accounts.getBalance(recipient, issuer), amount);
  assert.equal((await device.notes.get(funding.noteId))!.isConsumed(), false); // The second device still holds its unspent snapshot.
  const writes = () => ({ walletPrompts: prompts.length, publications: post.mock.callCount(), relays: put.mock.callCount(),
    acknowledgements: acknowledgements.mock.callCount(), executions: broadcast.mock.callCount() });
  const beforeAuthorization = writes();
  await assert.rejects(second.authorize(recall.id), { code: 'recall_unavailable', reason: 'spent', noteId: funding.noteId });
  assert.deepEqual(writes(), beforeAuthorization);
  await t.test('resuming a recorded recovery approval observes the winning spend before Guardian ACK or proving', async () => {
    assert.equal((await otherDevice.notes.get(funding.noteId))!.isConsumed(), false);
    const writesBefore = writes(), executionBefore = executed.mock.callCount(), stages: string[] = [];
    const result = await publisher.resumeSignedApproval(signed.id, undefined, stage => {
      if (stage === 'proving' || stage === 'submitting') stages.push(stage);
    })
      .then(() => undefined, (error: unknown) => error as { code?: string; reason?: string; noteId?: string });
    assert.deepEqual({ code: result?.code, reason: result?.reason, noteId: result?.noteId, stages, writes: writes(), executions: executed.mock.callCount() },
      { code: 'recall_unavailable', reason: 'spent', noteId: funding.noteId, stages: [], writes: writesBefore, executions: executionBefore });
  });
  assert.equal(transport.mock.callCount(), 0);
});
