import { mockDeployment } from './helpers/network.ts';
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import {
  Account, AccountId, AdviceMap, AuthSecretKey, FaucetType, FeltArray, MidenClient, Poseidon2, TransactionId, TransactionSummary, Word,
  RpcClient,
} from '@miden-sdk/miden-sdk';
import { GuardianHttpClient, SESSION_REQUEST_VERSION, type DeltaObject, type StateObject, type StateTail } from '@openzeppelin/guardian-client';
import { AccountInspector, buildConsumeNotesTransactionRequestFromNotes, createMultisigAccount, EcdsaSigner,
  executeForSummaryAtTip, Multisig, MultisigClient } from '@openzeppelin/miden-multisig-client';
import { AccountConflictError, MidenPilotWallet } from '@gotty/miden/miden';
import { inspectCandidateEvidence, sameCandidate } from '../src/miden/candidate-recovery/evidence.ts';
import type { CandidateIdentity } from '../src/miden/candidate-recovery/types.ts';
import type { OperationHandle } from '../src/miden/operation-recovery/types.ts';

const generation = '2026-11-26T01:00:00.100200Z', terminal = '2026-11-26T01:00:01.100200Z';
const empty = '0x' + '0'.repeat(64);
const state = (account: Account): StateObject => ({
  accountId: account.id().toString(), commitment: account.to_commitment().toHex(), stateJson: { data: Buffer.from(account.serialize()).toString('base64') },
  createdAt: generation, updatedAt: generation,
});

// Obtain real first and subsequent transitions for the same guarded account, signing and executing
// at the tip. Both approvals bind the original block, before the predecessor landed.
async function transitions(t: TestContext) {
  const chain = await MidenClient.createMock(); t.after(() => chain[Symbol.asyncDispose]());
  await chain.syncChain();
  const owner = AuthSecretKey.ecdsaWithRNG(), guardian = AuthSecretKey.ecdsaWithRNG();
  const guardianCommitment = guardian.publicKey().toCommitment().toHex();
  const { account } = await createMultisigAccount(chain, { threshold: 1, signerCommitments: [owner.publicKey().toCommitment().toHex()],
    guardianCommitment, signatureScheme: 'ecdsa', storageMode: 'private' });
  const id = account.id(), accountId = id.toString(), faucet = (await chain.accounts.create({
    type: FaucetType.FungibleFaucet, symbol: 'TEST', decimals: 0, maxSupply: 1000n,
  })).id();
  for (const amount of [20n, 31n]) await chain.transactions.mint({ account: faucet, to: id, amount, type: 'private' });
  await chain.proveBlock(); await chain.syncChain();
  const boundBlock = Number(await chain.getSyncHeight()), approvalExpiresAt = boundBlock + 300;
  const notes = await chain.notes.listAvailable({ account: id }), all = [];
  for (const note of notes) {
    const before = state((await chain.accounts.get(id))!);
    const { request } = await buildConsumeNotesTransactionRequestFromNotes(chain, [note.toNote()], {
      accountId, boundBlockNum: boundBlock, approvalExpirationDelta: 300,
    });
    const summary = await executeForSummaryAtTip(chain, accountId, request);
    const hash = summary.toCommitment(), advice = new AdviceMap();
    for (const secret of [owner, guardian]) {
      const key = Poseidon2.hashElements(new FeltArray([...secret.publicKey().toCommitment().toFelts(), ...hash.toFelts()]));
      advice.insert(key, new FeltArray(secret.sign(hash).toPreparedSignature(hash)));
    }
    const { txId, result } = await chain.transactions.submit(id, request.extendAdviceMap(advice));
    await chain.proveBlock(); await chain.syncChain();
    const after = state((await chain.accounts.get(id))!), nonce = Number(result.executedTransaction().finalAccountHeader().nonce().asInt());
    const delta: DeltaObject = { accountId, nonce, prevCommitment: before.commitment, newCommitment: after.commitment,
      status: { status: 'candidate', timestamp: generation }, deltaPayload: { txSummary: { data: Buffer.from(summary.serialize()).toString('base64') }, signatures: [] } };
    const handle: OperationHandle = { version: 1, network: 'testnet', accountId, guardianCommitment, nonce, proposalId: hash.toHex(),
      scanFrom: boundBlock + 81, txExpiresAt: boundBlock + 82, txId: txId.toHex() };
    all.push({ before, after, delta, handle, txId: txId.toHex(), boundBlock, boundHash: summary.blockCommitment().toHex(), approvalExpiresAt,
      included: Number(await chain.getSyncHeight()) });
  }
  assert.equal(all.length, 2);
  return { all, owner, guardianPublicKey: new EcdsaSigner(guardian).publicKey };
}

type Transition = Awaited<ReturnType<typeof transitions>>['all'][number];
function service(tx: Transition) {
  const { handle, before, after, delta, boundBlock, approvalExpiresAt } = tx;
  const entry = { nonce: handle.nonce, prevCommitment: before.commitment, newCommitment: after.commitment };
  const answers = {
    delta, canonical: before, nonce: handle.nonce - 1,
    tail: { queue: [entry], acceptsSubmissions: false, state: after } as StateTail,
    tip: approvalExpiresAt + 2, proofHeightOffset: 0, onChain: handle.nonce === 1 ? empty : before.commitment,
    boundHash: tx.boundHash, rows: [] as { id: string; block: number }[], scans: [] as number[][],
  };
  const sources = {
    guardian: {
      getDelta: async () => answers.delta,
      getCanonicalNonce: async () => ({ accountId: handle.accountId, nonce: answers.nonce, commitment: answers.canonical.commitment }),
      getState: async () => answers.canonical, getStateTail: async () => answers.tail,
    },
    rpc: {
      getBlockHeaderByNumber: async (n = answers.tip) => ({ blockNum: () => n, commitment: () => n === boundBlock ?
        Word.fromHex(answers.boundHash) : new Word(BigUint64Array.of(BigInt(n), 0n, 0n, 0n)) }),
      syncTransactions: async (from: number, to: number, ids: AccountId[]) => {
        assert.deepEqual(ids.map(id => id.toString()), [handle.accountId]);
        answers.scans.push([from, to]);
        return answers.rows.filter(r => r.block >= from && r.block <= to).map(r => ({
          accountId: () => AccountId.fromHex(handle.accountId), blockNum: () => r.block, id: () => TransactionId.fromHex(r.id),
        }));
      },
      getAccountProof: async (id: AccountId, _storage: unknown, height = answers.tip) => ({
        accountId: () => AccountId.fromHex(id.toString()), blockNum: () => height + answers.proofHeightOffset, accountCommitment: () => Word.fromHex(answers.onChain),
      }),
    } as unknown as RpcClient,
    checkAccount: (account: Account) => AccountInspector.fromAccount(account).guardianCommitment === handle.guardianCommitment,
    check: () => {},
  };
  const inspect = (locator = handle, reviewed?: CandidateIdentity) => inspectCandidateEvidence(sources, locator, reviewed);
  function finish(status: DeltaObject['status']) {
    answers.delta = { ...delta, status };
    if (status.status === 'canonical') {
      answers.canonical = after; answers.nonce = handle.nonce; answers.onChain = after.commitment;
      answers.rows.push({ id: tx.txId, block: tx.included });
    }
    answers.tail = { queue: [], acceptsSubmissions: true, state: answers.canonical };
  }
  return { answers, sources, inspect, finish };
}

test('expired candidate inspection reconciles the signed window against the guarded account and its queue', async t => {
  const { all: [creation, next], owner, guardianPublicKey } = await transitions(t);
  await t.test('candidate recovery scopes reviews, acknowledgements and cancellation to the open session', async t => {
    const { sources } = service(creation);
    const { handle } = creation;
    const guardian = GuardianHttpClient.prototype;
    t.mock.method(guardian, 'getPubkey', async () => ({ commitment: handle.guardianCommitment, pubkey: guardianPublicKey }));
    t.mock.method(guardian, 'getStatus', async () => ({ status: 'ok', environment: 'testnet', version: '0.20.0',
      sessions: { requestAuthVersion: SESSION_REQUEST_VERSION } }));
    t.mock.method(guardian, 'lookupAccountByKeyCommitment', async () => ({ accounts: [{ accountId: handle.accountId }] }));
    for (const name of ['getDelta', 'getCanonicalNonce', 'getState', 'getStateTail'] as const) {
      t.mock.method(guardian, name, sources.guardian[name]);
    }
    for (const name of ['getBlockHeaderByNumber', 'syncTransactions', 'getAccountProof'] as const) {
      t.mock.method(RpcClient.prototype, name, sources.rpc[name]);
    }
    t.mock.method(MultisigClient.prototype, 'startSession', async (signer: EcdsaSigner) => ({
      storeId: `${handle.guardianCommitment}:${signer.commitment}`.toLowerCase(),
    }));
    t.mock.method(MultisigClient.prototype, 'endSession', async () => true);
    t.mock.method(RpcClient.prototype, 'syncNotes', async () => { throw new Error('Unavailable'); });
    async function openSession(t: TestContext) {
      const device = await MidenClient.createMock();
      t.mock.method(MidenClient, 'create', async () => device);
      mockDeployment(t, device);
      const network = { guardianCommitment: handle.guardianCommitment, guardianUrl: 'https://guardian.invalid', rpcUrl: 'https://rpc.invalid',
        proverUrl: 'https://prover.invalid', tokenId: (await device.feeFaucetId()).toString() };
      const signer = new EcdsaSigner(owner);
      const approval = t.mock.method(signer, 'signRequest');
      const session = await MidenPilotWallet.open(network, signer, () => {});
      t.after(() => session.close());
      const read = await session.inspectExpiredCandidate(handle);
      assert.ok(read.status === 'eligible');
      return { session, review: read.review, approval };
    }
    const pendingResponse = () => Response.json({
      account_id: handle.accountId, nonce: handle.nonce, commitment: creation.after.commitment,
      state: 'pending', abandon_requested_at: terminal,
    }, { status: 202 });
    await t.test('only the issuing session can consume its latest review or remember an acknowledgement', async t => {
      const first = await openSession(t);
      const second = await openSession(t);
      const dispatch = t.mock.method(globalThis, 'fetch', async () => pendingResponse());
      const options = {
        acceptDependentOperationRisk: true as const, saved: [] as string[],
        async saveCheckpoint({ phase }: { phase: string }) { this.saved.push(phase); },
      };
      const stale = /Inspect the current candidate/;
      const refreshed = await first.session.inspectExpiredCandidate(handle);
      assert.ok(refreshed.status === 'eligible');
      assert.ok(Object.isFrozen(refreshed.review));
      // The newest review across both sessions still belongs only to its issuer.
      await assert.rejects(second.session.requestCandidateAbandonment(refreshed.review, options), stale);
      await assert.rejects(first.session.requestCandidateAbandonment(first.review, options), stale);
      await assert.rejects(first.session.requestCandidateAbandonment({ ...refreshed.review }, options), stale);
      const request = first.session.requestCandidateAbandonment(refreshed.review, options);
      options.saveCheckpoint = async () => assert.fail('The captured writer changed');
      await assert.rejects(first.session.requestCandidateAbandonment(refreshed.review, options), stale);
      const result = await request;
      assert.equal(result.status, 'acknowledged');
      assert.deepEqual(options.saved, ['prepared', 'acknowledged']);
      const checkpoint = structuredClone(result.checkpoint);
      assert.deepEqual(await first.session.getCandidateAbandonment(checkpoint), { status: 'waiting' });
      assert.deepEqual(await second.session.getCandidateAbandonment(checkpoint), { status: 'requestUnconfirmed' });
      assert.equal(first.approval.mock.callCount(), 1);
      assert.equal(second.approval.mock.callCount(), 0);
      await first.session.close();
      await second.session.close();
      const reopened = await openSession(t);
      assert.deepEqual(await reopened.session.getCandidateAbandonment(checkpoint), { status: 'requestUnconfirmed' });
      assert.equal(reopened.approval.mock.callCount(), 0);
      assert.equal(dispatch.mock.callCount(), 1);
    });
    for (const [code, expected] of [['conflict_pending_delta', 'account_busy'], ['commitment_mismatch', 'account_state_changed']] as const) {
      await t.test('the wallet maps a refused abandonment request to ' + expected, async t => {
        const { session, review } = await openSession(t);
        const dispatch = t.mock.method(globalThis, 'fetch', async () =>
          Response.json({ code, message: 'Conflict', meta: { retryable: false } }, { status: 409 }));
        const saved: string[] = [];
        await assert.rejects(session.requestCandidateAbandonment(review, {
          acceptDependentOperationRisk: true,
          saveCheckpoint: async checkpoint => { saved.push(checkpoint.phase); },
        }), (error: unknown) => error instanceof AccountConflictError && error.code === expected);
        assert.deepEqual(saved, ['prepared']);
        assert.equal(dispatch.mock.callCount(), 1);
      });
    }
    await t.test('closing during the last save preserves the result without waiting for host storage', async t => {
      const { session, review } = await openSession(t);
      t.mock.method(globalThis, 'fetch', async () => pendingResponse());
      let finish!: () => void;
      const pending = new Promise<void>(resolve => { finish = resolve; });
      const result = await session.requestCandidateAbandonment(review, {
        acceptDependentOperationRisk: true,
        saveCheckpoint: async checkpoint => {
          if (checkpoint.phase === 'acknowledged') {
            void session.close();
            await pending;
          }
        },
      });
      assert.equal(result.status, 'acknowledged');
      assert.equal(result.persisted, false);
      await session.close();
      finish();
      await assert.rejects(async () => session.getCandidateAbandonment(result.checkpoint), { name: 'AbortError' });
    });
    for (const phase of ['queued', 'before the signature', 'after the signature'] as const) {
      await t.test('cancels promptly while ' + phase, async t => {
        const { session, review, approval } = await openSession(t);
        const caller = new AbortController();
        let enter!: () => void, release!: () => void;
        const entered = new Promise<void>(resolve => { enter = resolve; });
        const held = new Promise<void>(resolve => { release = resolve; });
        const expectedPrompts = Number(phase === 'after the signature');
        const post = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected maintenance POST'); });
        let previous: Promise<unknown> | undefined;
        if (phase === 'queued') {
          t.mock.method(Multisig.prototype, 'deltaHistory', async () => { enter(); await held; return { entries: [] }; });
          previous = session.getHistory().catch(() => {});
          await entered;
        } else {
          t.mock.method(guardian, 'getDelta', async () => {
            if (approval.mock.callCount() === expectedPrompts) { enter(); await held; }
            return sources.guardian.getDelta();
          });
        }
        const saved: string[] = [];
        const request = session.requestCandidateAbandonment(review, { signal: caller.signal, acceptDependentOperationRisk: true,
          saveCheckpoint: async checkpoint => { saved.push(checkpoint.phase); } });
        const outcome = request.then(() => 'unexpected success', (error: Error) => error.name);
        try {
          await entered;
          if (phase === 'before the signature') caller.abort();
          else void session.close();
          assert.equal(await Promise.race([outcome, new Promise(resolve => setImmediate(() => resolve('still pending')))]), 'AbortError');
        } finally { release(); }
        await previous;
        await session.close();
        assert.equal(approval.mock.callCount(), expectedPrompts);
        assert.deepEqual(saved, phase === 'queued' ? [] : ['prepared']);
        assert.equal(post.mock.callCount(), 0);
      });
    }
    for (const phase of ['dispatched', 'acknowledged'] as const) {
      await t.test(phase, async t => {
        const { session, review, approval } = await openSession(t);
        const dispatch = t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
          if (phase === 'dispatched') {
            void session.close();
            init.signal!.throwIfAborted();
          }
          return pendingResponse();
        });
        const saved: string[] = [];
        const result = await session.requestCandidateAbandonment(review, { acceptDependentOperationRisk: true,
          saveCheckpoint: async checkpoint => {
            if (checkpoint.phase === 'acknowledged') {
              void session.close();
              throw new Error('Host storage closed');
            }
            saved.push(checkpoint.phase);
          } });
        assert.deepEqual(saved, ['prepared']);
        assert.equal(result.status, phase === 'dispatched' ? 'requestUnknown' : 'acknowledged');
        assert.equal(result.checkpoint.txId, handle.txId);
        if (result.status === 'acknowledged') {
          assert.equal(result.persisted, false);
          assert.equal(result.checkpoint.abandonRequestedAt, terminal);
        }
        assert.equal(session.signal.aborted, true);
        await assert.rejects(async () => session.getCandidateAbandonment(result.checkpoint), { name: 'AbortError' });
        assert.equal(approval.mock.callCount(), 1);
        assert.equal(dispatch.mock.callCount(), 1);
      });
    }
  });
  await t.test('new and existing accounts verify every signed block even when the saved transaction hint is much shorter', async () => {
    for (const tx of [creation, next]) {
      const { answers, inspect } = service(tx), { boundBlock: first, approvalExpiresAt: end } = tx;
      answers.tail.acceptsSubmissions = tx === next;
      if (tx === next) answers.rows.push({ id: creation.txId, block: creation.included });
      const result = await inspect();
      assert.equal(result.status, 'eligible');
      if (result.status !== 'eligible') return;
      assert.equal(result.review.txId, tx.txId);
      assert.equal(result.review.boundBlockCommitment, tx.boundHash);
      assert.equal(result.review.prevCommitment, tx.before.commitment);
      assert.equal(result.review.newCommitment, tx.after.commitment);
      assert.equal(result.review.acceptsSubmissions, tx === next);
      assert.deepEqual([result.review.boundBlock, result.review.approvalExpiresAt, result.review.candidateTimestamp], [first, end, generation]);
      const scannedBlocks = answers.scans.flatMap(([from, to]) => Array.from({ length: to - from + 1 }, (_, index) => from + index));
      assert.deepEqual(scannedBlocks, Array.from({ length: end - first + 1 }, (_, index) => first + index));
      answers.tip = end;
      assert.deepEqual(await inspect(), { status: 'notExpired', approvalExpiresAt: end, observedTip: end });
    }
  });
  await t.test('inclusion after the saved expiry wins even while Guardian still has the candidate', async () => {
    const { answers, inspect } = service(next);
    answers.rows.push({ id: next.txId, block: next.approvalExpiresAt });
    answers.onChain = next.after.commitment;
    assert.deepEqual(await inspect(), {
      status: 'landed', receipt: { proposalId: next.handle.proposalId, txId: next.txId, block: next.approvalExpiresAt },
    });
  });
  await t.test('a moving tip extends the scan and a changed tip hash invalidates its account proof', async () => {
    const s = service(next), header = s.sources.rpc.getBlockHeaderByNumber;
    const expiry = next.approvalExpiresAt;
    let tipReads = 0;
    s.sources.rpc.getBlockHeaderByNumber = height => header(height ?? (++tipReads === 1 ? expiry - 2 : expiry + 1));
    s.answers.rows.push({ id: next.txId, block: expiry });
    s.answers.onChain = next.after.commitment;
    assert.deepEqual(await s.inspect(), { status: 'landed', receipt: { proposalId: next.handle.proposalId, txId: next.txId, block: expiry } });

    const changed = service(next), stable = changed.sources.rpc.getBlockHeaderByNumber;
    changed.sources.rpc.getBlockHeaderByNumber = async height => {
      const original = await stable(height);
      if (height === changed.answers.tip) original.commitment = () => Word.fromHex(empty);
      return original;
    };
    assert.equal((await changed.inspect()).status, 'inconclusive');
  });
  await t.test('descendants, inconsistent Guardian state and incomplete chain evidence prevent review', async () => {
    for (const change of [
      (s: ReturnType<typeof service>) => s.answers.tail.queue.push({ ...s.answers.tail.queue[0], nonce: 3 }),
      (s: ReturnType<typeof service>) => { s.answers.tail.state = next.before; },
      (s: ReturnType<typeof service>) => { s.answers.tail.state = { ...next.after, updatedAt: terminal }; },
      (s: ReturnType<typeof service>) => { s.answers.canonical = creation.before; },
      (s: ReturnType<typeof service>) => { s.answers.proofHeightOffset = -1; },
      (s: ReturnType<typeof service>) => { s.answers.boundHash = empty; },
      (s: ReturnType<typeof service>) => { s.answers.onChain = empty; },
      (s: ReturnType<typeof service>) => { s.sources.checkAccount = () => false; },
      (s: ReturnType<typeof service>) => {
        const sync = s.sources.rpc.syncTransactions;
        s.sources.rpc.syncTransactions = async (...args) => {
          if (args[0] > next.boundBlock) throw Error('RPC could not provide the second page');
          return sync(...args);
        };
      },
    ]) {
      const s = service(next);
      change(s);
      assert.equal((await s.inspect()).status, 'inconclusive');
    }
  });
  await t.test('a child admitted before the closing read prevents review, even when the candidate and canonical head stay unchanged', async () => {
    const s = service(next);
    s.answers.tail.acceptsSubmissions = true;
    const tail = s.answers.tail, [parent] = tail.queue;
    let reads = 0;
    s.sources.guardian.getStateTail = async () => ++reads === 1 ? tail : {
      ...tail, queue: [parent, { nonce: parent.nonce + 1, prevCommitment: parent.newCommitment, newCommitment: empty }],
    };
    assert.equal((await s.inspect()).status, 'inconclusive');
  });
  await t.test('a requeued generation invalidates an older review and a changing generation invalidates the scan', async () => {
    const s = service(next), first = await s.inspect();
    assert.equal(first.status, 'eligible');
    if (first.status !== 'eligible') return;
    s.answers.delta = { ...next.delta, status: { status: 'candidate', timestamp: terminal } };
    s.answers.tail.state = { ...next.after, updatedAt: terminal };
    assert.equal((await s.inspect(next.handle, first.review)).status, 'inconclusive');
    const latest = await s.inspect();
    assert.equal(latest.status, 'eligible');
    if (latest.status !== 'eligible') return;
    assert.equal(sameCandidate(first.review, latest.review), false);
    let calls = 0;
    s.sources.guardian.getDelta = async () => ++calls === 1 ? next.delta : s.answers.delta;
    assert.equal((await s.inspect()).status, 'inconclusive');
  });
  await t.test('the exact terminal reasons and the original transaction stay distinct', async () => {
    const s = service(next), first = await s.inspect();
    assert.equal(first.status, 'eligible');
    if (first.status !== 'eligible') return;
    // This discard predates the reviewed generation by a single nanosecond.
    s.finish({ status: 'discarded', timestamp: '2026-11-26T01:00:00.100199999Z', reason: 'client_abandoned' });
    assert.equal((await s.inspect(next.handle, first.review)).status, 'inconclusive');
    s.finish({ status: 'retained', timestamp: terminal, reason: 'retry_exhausted' });
    assert.deepEqual(await s.inspect(next.handle, first.review), { status: 'retained' });
    s.finish({ status: 'discarded', timestamp: terminal, reason: 'client_abandoned' });
    assert.deepEqual(await s.inspect(next.handle, first.review), { status: 'abandoned' });
    assert.equal((await s.inspect(next.handle, { ...first.review, proposalId: creation.handle.proposalId })).status, 'inconclusive');
    s.finish({ status: 'discarded', timestamp: terminal, reason: 'expired' });
    assert.equal((await s.inspect()).status, 'inconclusive');
    s.finish({ status: 'canonical', timestamp: terminal });
    assert.deepEqual(await s.inspect(next.handle, first.review), {
      status: 'landed', receipt: { proposalId: next.handle.proposalId, txId: next.txId, block: next.included },
    });
    const original = { ...next.handle, proposalId: creation.handle.proposalId, txId: creation.txId };
    assert.deepEqual(await s.inspect(original), { status: 'replaced' });
    s.answers.rows.length = 0;
    assert.equal((await s.inspect(original)).status, 'inconclusive');
    s.answers.delta = { ...s.answers.delta, deltaPayload: { ...s.answers.delta.deltaPayload, txSummary: { data: 'opaque' } } };
    assert.equal((await s.inspect(original)).status, 'inconclusive');
  });
  await t.test('an unbounded or over-budget signed approval never starts an account scan', async () => {
    for (const expiry of [0, next.boundBlock, next.boundBlock + 4096]) {
      const s = service(next), bytes = Buffer.from(next.delta.deltaPayload.txSummary.data, 'base64');
      bytes.writeBigUInt64LE(BigInt(expiry), bytes.length - 6 * 8);
      s.answers.delta = { ...next.delta, deltaPayload: { ...next.delta.deltaPayload, txSummary: { data: bytes.toString('base64') } } };
      const proposalId = TransactionSummary.deserialize(bytes).toCommitment().toHex();
      assert.equal((await s.inspect({ ...next.handle, proposalId })).status, 'inconclusive');
      assert.equal(s.answers.scans.length, 0);
    }
  });
});
