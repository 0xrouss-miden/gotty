import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MidenClient, RpcClient, TransactionId, TransactionSummary, Word } from '@miden-sdk/miden-sdk';
import { EcdsaSigner, MultisigClient } from '@openzeppelin/miden-multisig-client';
import type { DeltaObject, ExecutionDelta, ProposalToSign, Signer } from '@openzeppelin/guardian-client';
import { MidenPilotWallet } from '@gotty/miden/miden';
import type { OperationHandle } from '../src/miden/operation-recovery/types.ts';
import { isSubmissionOutcomeUnknown } from '../src/miden/transactions/submission-error.ts';
import { createGuardianFixture } from './helpers/guardian-fixture.ts';
import { unavailableWorker } from './helpers/native-execution.ts';

test('only the native indeterminate submission for this execution permits a resend', () => {
  const txId = '0x' + '1'.repeat(64);
  const message = `failed to submit proven transaction: submission of transaction ${txId} came back without a definite outcome, the node may have accepted it`;
  assert.ok(isSubmissionOutcomeUnknown(new Error(message), txId));
  for (const other of [message, { message }, null, new Error('RPC failed: ' + message), new Error(message.replace('without', 'with')),
    new Error(message.replace(txId, '0x' + '2'.repeat(64)))]) assert.equal(isSubmissionOutcomeUnknown(other, txId), false);
});

test('a proof can only be resent under the original reservation', async t => {
  const {
    account, accountFile, accountId, advance, chain, commitment, drafts, full, guardian, guardianApi, header,
    network, note, noteId, now, offeredToken, openDevice, otherDraft, owner, pay, post, put, receive, requestedToken,
    secondId, taker,
  } = await createGuardianFixture(t);

  // Independent devices start at the same funded MockChain state. Only the submission transport and
  // Guardian's HTTP responses are controlled; each device signs, executes and proves its actual fill.
  const unrelatedDraft = drafts.get(otherDraft.id)!;
  for (const mode of [
    'resend', 'lost response', 'refresh before index', 'refresh at expiry', 'late index', 'late confirmation', 'late conflict', 'included during scan', 'consumed during scan',
    'filled by another account', 'other executor', 'replaced', 'second failure',
    'spent locally', 'spent before proof retry', 'spent during proof retry', 'proof retry', 'mismatched proof',
    'reservation lost during input read', 'expires during input read',
    'apply failure', 'cancel after acceptance', 'expired', 'expires during scan', 'session ended', 'logout during retry save', 'checkpoint failure', 'missing transaction reservation', 'rejected',
    'expires checking checkout', 'expires checking checkout resend', 'expires at final reservation', 'expires at final resend reservation',
    'reservation lost during height read', 'local prover unavailable',
  ] as const) {
    await t.test(`explicit proof submission recovery: ${mode}`, async t => {
      drafts.clear();
      drafts.set(otherDraft.id, unrelatedDraft);
      const priorCreates = post.mock.callCount(), priorApprovals = put.mock.callCount();
      const local = await openDevice(chain, accountFile);
      const localOnly = mode === 'local prover unavailable';
      const allowStartup = localOnly ? unavailableWorker(t) : undefined;
      const signingWallet = new EcdsaSigner(owner), ack = new EcdsaSigner(guardian);
      const signatures = t.mock.method(signingWallet, 'signCommitment');
      const signProposal = t.mock.fn((proposal: ProposalToSign) => signingWallet.signCommitment(proposal.commitment));
      const deliveredDuringScan = mode === 'included during scan' || mode === 'consumed during scan';
      const delayedReceipt = mode === 'lost response' || mode === 'refresh before index' || mode === 'refresh at expiry';
      if (delayedReceipt) Object.assign(signingWallet, { signProposal });
      const walletAuth = t.mock.method(signingWallet, 'signAccountIdWithTimestamp');
      let guarded!: Signer, requestAuth = false;
      t.mock.method(MultisigClient.prototype, 'startSession', async (signer: Signer) => {
        guarded = signer;
        return { storeId: `${ack.commitment}:${signer.commitment}`.toLowerCase() };
      });
      const checkpoints: OperationHandle[] = [];
      const lifetime = new AbortController(), caller = new AbortController();
      t.mock.method(MidenClient, 'create', async () => local);
      let status: 'candidate' | 'retained' | 'canonical' | 'discarded' = 'candidate', chainUnavailable = false;
      let reported: DeltaObject;
      let base = commitment;
      t.mock.method(guardianApi, 'getCanonicalNonce', async () => {
        if (requestAuth) await guarded.signAccountIdWithTimestamp(accountId, Date.now());
        return { accountId, nonce: Number(account.nonce().asInt()), commitment: base };
      });
      t.mock.method(guardianApi, 'getDeltaHistory', async () => ({ entries: [] }));
      t.mock.method(guardianApi, 'getDelta', async () => ({ ...reported, status: { status, timestamp: now } }));
      t.mock.method(guardianApi, 'pushDelta', async (delta: ExecutionDelta) => {
        const summary = TransactionSummary.deserialize(Uint8Array.from(Buffer.from(delta.deltaPayload.data, 'base64')));
        const proposalId = summary.toCommitment().toHex();
        const published = drafts.get(proposalId);
        assert.ok(published);
        assert.equal(published.accountId, accountId);
        assert.equal(delta.prevCommitment, published.prevCommitment);
        assert.equal(delta.nonce, published.nonce);
        assert.equal(published.deltaPayload.txSummary.data, delta.deltaPayload.data);
        reported = published;
        return { accountId, nonce: delta.nonce, ackScheme: 'ecdsa', ackPubkey: ack.publicKey,
          ackSig: await ack.signCommitment(proposalId) };
      });
      let deliveredId: string | undefined, landed: { id: string; block: number } | undefined;
      let indexed = true, head = header.blockNum(), spentAt: number | undefined;
      let reservationAvailable = true, dropOnNextTip = false;
      const interruptedInput = mode === 'reservation lost during input read' || mode === 'expires during input read';
      let released = 0, finalReservation = false;
      let proofs = 0, remoteProofs = 0, submissions = 0, applies = 0;
      const nullifiers = t.mock.method(RpcClient.prototype, 'getNullifierCommitHeight', async (id: Word, from: number) => {
        assert.equal(id.toHex(), note.nullifier().toHex());
        assert.ok(from <= head);
        if (proofs === 2 && interruptedInput) {
          const expiry = checkpoints.at(-1)?.txExpiresAt;
          assert.ok(expiry);
          if (mode === 'expires during input read') head = expiry;
          else reservationAvailable = false;
        }
        return spentAt;
      });
      const ranges: [number, number][] = [];
      let afterRange: (() => Promise<void>) | undefined;
      async function mineBlock() { await local.proveBlock(); head++; }
      t.mock.method(RpcClient.prototype, 'getBlockHeaderByNumber', async (requested?: number) => {
        if (requested !== undefined) return header;
        if (dropOnNextTip) reservationAvailable = false;
        const current = head;
        return { blockNum: () => current };
      });
      t.mock.method(RpcClient.prototype, 'syncTransactions', async (from: number, to: number) => {
        ranges.push([from, to]);
        if (chainUnavailable) throw new Error('RPC unavailable');
        const found = landed;
        await afterRange?.();
        return indexed && found && found.block >= from && found.block <= to ? [{ id: () => ({ toHex: () => found.id }),
          accountId: () => taker.id(), blockNum: () => found.block }] : [];
      });
      const execute = local.transactions.executeRequest.bind(local.transactions);
      const proofRetry = interruptedInput || mode === 'spent locally' || mode === 'spent before proof retry' ||
        mode === 'spent during proof retry' || mode === 'proof retry';
      t.mock.method(local.transactions, 'executeRequest', async (...args: Parameters<typeof execute>) => {
        const executed = await execute(...args);
        const prove = executed.prove.bind(executed);
        if (localOnly) {
          t.mock.method(executed, 'prove', (options?: Parameters<typeof prove>[0]) => {
            if (options?.prover?.endpoint()) {
              remoteProofs++;
              throw new Error('A local session contacted the remote prover');
            }
            return prove(options);
          });
          return executed;
        }
        t.mock.method(executed, 'prove', async () => {
          proofs++;
          if (proofRetry && proofs === 1) throw new Error('Prover offline');
          const proven = await prove(); // MockChain's prover, with no remote connection.
          if (mode === 'spent during proof retry') spentAt = head;
          const free = proven.proof.free?.bind(proven.proof);
          Object.defineProperty(proven.proof, 'free', { value: () => { released++; free?.(); } });
          const submit = proven.submit.bind(proven);
          const id = proven.proof.id().toHex();
          assert.equal(proven.result.id().toHex(), id);
          if (mode === 'mismatched proof') {
            assert.notEqual(id, secondId);
            t.mock.method(proven.proof, 'id', () => TransactionId.fromHex(secondId));
          }
          t.mock.method(proven, 'submit', async () => {
            submissions++;
            if (mode === 'rejected') throw new Error('Invalid transaction proof');
            const unknown = new Error(`failed to submit proven transaction: submission of transaction ${id} came back without a definite outcome, so the node may or may not have accepted it`);
            const loseReply = delayedReceipt || mode === 'late index' || mode === 'late confirmation' || mode === 'late conflict';
            if (mode === 'second failure' || (submissions === 1 && !loseReply && !proofRetry && !deliveredDuringScan && mode !== 'apply failure' && mode !== 'cancel after acceptance')) throw unknown;
            const accepted = await submit();
            deliveredId = id;
            if (mode === 'cancel after acceptance') caller.abort();
            if (deliveredDuringScan) throw unknown;
            if (loseReply) {
              await advance(local);
              head = await local.getSyncHeight();
              landed = { id, block: head };
              throw unknown;
            }
            const apply = accepted.apply.bind(accepted);
            t.mock.method(accepted, 'apply', () => {
              applies++;
              if (mode === 'apply failure') throw new Error('Local store failed after admission');
              return apply();
            });
            return accepted;
          });
          return proven;
        });
        return executed;
      });
      const sessionNetwork = { ...network, tokenId: (await local.feeFaucetId()).toString() };
      class DeviceOptions {
        readonly journal = checkpoints;
        get signal() { return lifetime.signal; }
        get proving() { return localOnly ? 'local' as const : 'remote' as const; }
        onOperationUpdate(handle: OperationHandle) {
          this.journal.push(structuredClone(handle));
          if (mode === 'checkpoint failure' && handle.txId) throw new Error('Could not save transaction');
        }
      }
      const session = await MidenPilotWallet.open(localOnly ? Object.create(sessionNetwork) : sessionNetwork, signingWallet, () => {}, undefined,
        new DeviceOptions());
      t.after(() => session.close());
      const review = await session.prepareSwapFill({ noteId, noteBytes: Uint8Array.from(full), confirmDisclosure(details) {
        if (localOnly) {
          assert.deepEqual(details.prover, { mode: 'local' });
          // Host code can edit its copy of the disclosure without changing the session's policy.
          Object.assign(details.prover, { mode: 'remote', url: network.proverUrl });
        }
        return true;
      } });
      assert.equal(drafts.has(review.id), false);
      assert.equal(post.mock.callCount(), priorCreates);
      if (localOnly) {
        await assert.rejects(session.authorize(review.id), { code: 'local_prover_unavailable' });
        assert.deepEqual(checkpoints, []);
        assert.equal(post.mock.callCount(), priorCreates);
        assert.equal(signatures.mock.callCount(), 0);
        assert.equal(remoteProofs, 0);
        assert.equal((await session.refresh()).retryProof, false);
        allowStartup!();
        post.mock.mockImplementationOnce(async () => { throw new Error('Connection interrupted before delivery'); });
        await assert.rejects(session.authorize(review.id), { code: 'approval_publication_unknown', proposalId: review.id });
        allowStartup!(false);
        await assert.rejects(session.resumeSignedApproval(review.id), { code: 'local_prover_unavailable' });
        assert.equal(post.mock.callCount(), priorCreates + 1);
        assert.equal(signatures.mock.callCount(), 1);
        // A later startup can reuse the retained signature. Even a ready worker may fail during proving.
        allowStartup!();
        // A live probe can fail after Guardian reports that the first signed upload is missing.
        const unknown = { code: 'approval_publication_unknown', proposalId: review.id };
        const getProposal = guardianApi.getDeltaProposal;
        const reconcile = t.mock.method(guardianApi, 'getDeltaProposal');
        const interruptRead = (arm: () => void) => reconcile.mock.mockImplementationOnce(async function (
          this: typeof guardianApi, ...args: Parameters<typeof getProposal>) {
          try { return await getProposal.apply(this, args); } finally { arm(); }
        });
        interruptRead(() => t.mock.method(local, 'checkHealth').mock.mockImplementationOnce(async () => { throw new Error('RPC offline'); }));
        await assert.rejects(session.resumeSignedApproval(review.id), unknown);
        interruptRead(() => t.mock.method(guardianApi, 'getStatus').mock.mockImplementationOnce(async () => { throw new Error('Guardian offline'); }));
        await assert.rejects(session.resumeSignedApproval(review.id), unknown);
        interruptRead(() => t.mock.method(local, 'syncChain').mock.mockImplementationOnce(async () => { throw new Error('RPC sync interrupted'); }));
        await assert.rejects(session.resumeSignedApproval(review.id), unknown);
        interruptRead(() => t.mock.method(guardianApi, 'getCanonicalNonce').mock.mockImplementationOnce(async () => {
          throw new Error('Guardian connection interrupted');
        }));
        await assert.rejects(session.resumeSignedApproval(review.id), unknown);
        assert.equal(reconcile.mock.callCount(), 4);
        assert.equal(post.mock.callCount(), priorCreates + 1);
        assert.equal(signatures.mock.callCount(), 1);
        const verify = () => { if (!reservationAvailable) throw new Error('Order reservation lost'); };
        await assert.rejects(session.resumeSignedApproval(review.id, undefined, undefined, verify), /local proving failed/i);
        assert.equal((await session.refresh()).retryProof, true);
        const syncChain = local.syncChain.bind(local);
        const sync = t.mock.method(local, 'syncChain');
        const progress = t.mock.fn();
        await assert.rejects(session.retryProof(AbortSignal.abort(), progress), { name: 'AbortError' });
        assert.equal(sync.mock.callCount(), 0);
        assert.equal(progress.mock.callCount(), 0);
        const canceled = session.retryProof(AbortSignal.abort(), progress);
        const snapshot = session.refresh();
        await assert.rejects(canceled, { name: 'AbortError' });
        assert.equal((await snapshot).retryProof, true);
        const stop = new AbortController();
        sync.mock.mockImplementationOnce(async () => { stop.abort(); return syncChain(); });
        requestAuth = true;
        const authBefore = walletAuth.mock.callCount();
        await assert.rejects(session.retryProof(stop.signal, progress), { name: 'AbortError' });
        await assert.rejects(session.retryProof(undefined, progress), /fresh Guardian authorization/);
        assert.equal(walletAuth.mock.callCount(), authBefore);
        assert.equal(progress.mock.callCount(), 0);
        requestAuth = false;
        reservationAvailable = false;
        await assert.rejects(session.retryProof(), /order reservation lost/i);
        reservationAvailable = true;
        await assert.rejects(session.retryProof(), /local proving failed/i);
        assert.deepEqual(checkpoints, [review.operation]);
        assert.equal(post.mock.callCount(), priorCreates + 2);
        assert.deepEqual(post.mock.calls.at(-1)?.arguments[0], post.mock.calls.at(-2)?.arguments[0]);
        assert.equal(signatures.mock.callCount(), 1);
        assert.equal(remoteProofs, 0);
        lifetime.abort();
        assert.equal(session.signal.aborted, true);
        return;
      }
      let releaseSave!: () => void, saving: AbortSignal | undefined;
      let verified: OperationHandle | undefined;
      const verify = (handle: OperationHandle, active: AbortSignal) => {
        verified = handle;
        if (!reservationAvailable) throw new Error('Order lost its transaction');
        if (!handle.txId || handle.txExpiresAt === undefined) return;
        if (mode === 'logout during retry save' && submissions > 0) {
          saving = active;
          const save = new Promise<void>(resolve => { releaseSave = resolve; });
          lifetime.abort();
          return save;
        }
        if (mode === 'missing transaction reservation') throw new Error('Order lost its transaction');
        if (mode === 'expires checking checkout' || (mode === 'expires checking checkout resend' && submissions > 0)) head = handle.txExpiresAt;
        if (mode === 'reservation lost during height read') dropOnNextTip = true;
        if (finalReservation) head = handle.txExpiresAt;
      };
      const stoppedAtCheckpoint = mode === 'checkpoint failure' || mode === 'missing transaction reservation' ||
        mode === 'expires checking checkout' || mode === 'expires at final reservation' || mode === 'reservation lost during height read';
      const reason = mode === 'apply failure' ? /local store failed/i : mode === 'checkpoint failure' ? /could not save/i :
        mode === 'missing transaction reservation' || mode === 'reservation lost during height read' ? /order lost its transaction/i :
        mode === 'expires checking checkout' || mode === 'expires at final reservation' ? /expired before submission/i :
        mode === 'rejected' ? /invalid transaction proof/i : /without a definite outcome/i;
      const authorization = session.authorize(review.id, caller.signal, step => {
        if (step === 'submitting' && mode === 'expires at final reservation') finalReservation = true;
      }, verify);
      if (mode === 'mismatched proof') {
        await assert.rejects(authorization, /proof does not match the reviewed execution/i);
        assert.deepEqual(checkpoints, [review.operation]);
        assert.equal(released, 1);
        assert.deepEqual([signatures.mock.callCount(), proofs, submissions, applies], [1, 1, 0, 0]);
        return;
      }
      if (proofRetry) {
        await assert.rejects(authorization, /Prover offline/);
        const reads = nullifiers.mock.callCount();
        if (mode === 'spent locally') {
          const get = local.notes.get.bind(local.notes);
          t.mock.method(local.notes, 'get', async (id: string) => {
            const record = await get(id);
            if (record && id === noteId) t.mock.method(record, 'isConsumed', () => true);
            return record;
          });
        }
        assert.equal((await session.refresh()).retryProof, mode !== 'spent locally');
        if (mode === 'spent before proof retry') spentAt = head;
        if (mode === 'proof retry') {
          spentAt = head + 1;
          await assert.rejects(session.retryProof(), /invalid.*consumption block/i);
          spentAt = undefined;
          assert.equal((await session.refresh()).retryProof, true);
          assert.deepEqual([proofs, signatures.mock.callCount(), submissions], [1, 1, 0]);
          reservationAvailable = false;
          await assert.rejects(session.retryProof(), /order lost its transaction/i);
          assert.equal(proofs, 1, 'A stale checkout must not send the witness for another proof');
          assert.deepEqual(checkpoints, [review.operation]);
          reservationAvailable = true;
        }
        if (mode === 'proof retry') await session.retryProof();
        else if (interruptedInput) await assert.rejects(session.retryProof(),
          mode === 'expires during input read' ? /expired before submission/i : /order lost its transaction/i);
        else await assert.rejects(session.retryProof(), mode === 'spent locally' ? /no longer eligible/ : /already consumed/);
        if (!interruptedInput) assert.equal((await session.refresh()).retryProof, false);
        assert.equal(signatures.mock.callCount(), 1);
        assert.equal(proofs, mode === 'spent locally' || mode === 'spent before proof retry' ? 1 : 2);
        const inputReads = mode === 'spent locally' ? 0 : mode === 'spent before proof retry' ? 1 : 2;
        assert.equal(nullifiers.mock.callCount() - reads, inputReads + (mode === 'proof retry' ? 2 : 0));
        assert.equal(submissions, mode === 'proof retry' ? 1 : 0);
        if (mode === 'reservation lost during input read') {
          // The proof was saved, but never submitted. A retry must check the enriched handle.
          verified = undefined;
          await assert.rejects(session.retryProof(), /order lost its transaction/i);
          assert.ok(checkpoints[1]?.txId);
          assert.deepEqual(verified, checkpoints[1]);
          assert.equal(proofs, 2);
        }
        return;
      }
      if (mode === 'cancel after acceptance') {
        await authorization;
        assert.ok(caller.signal.aborted);
      } else await assert.rejects(authorization, reason);
      if (stoppedAtCheckpoint) assert.equal(released, 1);
      assert.equal(post.mock.callCount(), priorCreates + 1);
      assert.equal(put.mock.callCount(), priorApprovals);
      const published = post.mock.calls.at(-1)!.arguments[0];
      assert.equal(published.accountId, accountId);
      assert.equal(published.nonce, review.operation.nonce);
      assert.equal(published.deltaPayload.baseCommitment, commitment);
      assert.deepEqual(published.deltaPayload.metadata?.noteIds, [noteId]);
      assert.equal(published.deltaPayload.metadata?.consumeNotesNotes?.[0], Buffer.from(note.serialize()).toString('base64'));
      const [approval] = published.deltaPayload.signatures;
      assert.equal(published.deltaPayload.signatures.length, 1);
      assert.equal(approval.signerId, signingWallet.commitment);
      assert.equal(signatures.mock.calls[0].arguments[0], review.id);
      assert.equal(approval.signature.signature, await signatures.mock.calls[0].result);
      assert.equal(checkpoints.length, 2);
      const { txId, txExpiresAt } = checkpoints[1];
      assert.ok(txId && txExpiresAt !== undefined);
      assert.deepEqual(checkpoints, [review.operation, { ...review.operation, txId, txExpiresAt }]);
      if (mode === 'resend' || mode === 'second failure' || mode === 'expired' || mode === 'session ended') {
        assert.deepEqual((await session.refresh()).retrySubmission, { txId, txExpiresAt });
      }
      if (mode === 'resend') {
        for (const height of [head + 1, review.operation.scanFrom - 1]) {
          spentAt = height;
          await assert.rejects(session.retrySubmission(txId), /invalid.*consumption block/i);
          spentAt = undefined;
          assert.deepEqual((await session.refresh()).retrySubmission, { txId, txExpiresAt });
          assert.deepEqual([proofs, signatures.mock.callCount(), submissions], [1, 1, 1]);
        }
        const scansBeforeRead = ranges.length;
        await assert.rejects(session.getFungibleBalances(), { code: 'account_busy' });
        assert.equal(ranges.length, scansBeforeRead, 'a pending vault read never scans for the transaction');
        assert.equal((await session.getOperationStatus(checkpoints[1])).status, 'pending');
        assert.equal((await session.getOperationStatus({ ...checkpoints[1], proposalId: otherDraft.id })).status, 'unknown');
        reservationAvailable = false;
        await assert.rejects(session.retrySubmission(txId), /order lost its transaction/i);
        assert.equal(submissions, 1);
        reservationAvailable = true;
        const scans = ranges.length;
        await assert.rejects(session.prepareSwapFill({ noteId, noteBytes: full, reusePendingProposal: false,
          confirmDisclosure: () => assert.fail('A new order must leave the pending transaction to its owner') }), { code: 'account_busy' });
        assert.equal(ranges.length, scans);
        await assert.rejects(session.retrySubmission(secondId));
        await assert.rejects(session.retrySubmission(txId, AbortSignal.abort()));
        const cancellation = new AbortController();
        await assert.rejects(session.retrySubmission(txId, cancellation.signal, () => cancellation.abort()), { name: 'AbortError' });
        requestAuth = true;
        await assert.rejects(session.retrySubmission(txId), /fresh Guardian authorization/);
        requestAuth = false;
        chainUnavailable = true;
        await assert.rejects(session.retrySubmission(txId));
        chainUnavailable = false;
        status = 'retained';
        await assert.rejects(session.retrySubmission(txId));
        status = 'candidate';
        base = Word.fromHex(secondId).toHex();
        await assert.rejects(session.retrySubmission(txId));
        base = commitment;
        const healthy = local.checkHealth.bind(local);
        const health = t.mock.method(local, 'checkHealth');
        for (const changed of [false, true]) {
          const outcome = session.retrySubmission(txId, undefined, stage => {
            if (stage === 'submitting') health.mock.mockImplementationOnce(async () => {
              if (!changed) throw new Error('RPC offline just before resend');
              return { ...await healthy(), genesisCommitment: '0x' + '0'.repeat(64) };
            });
          });
          await assert.rejects(outcome, changed ? /different Miden genesis/ : /RPC is unavailable/);
          assert.deepEqual([signatures.mock.callCount(), proofs, submissions, released], [1, 1, 1, 0]);
        }
        const beforeRewind = head;
        afterRange = async () => { head = beforeRewind - 1; };
        await assert.rejects(session.retrySubmission(txId));
        head = beforeRewind;
        afterRange = async () => { head = beforeRewind + 1; };
        await assert.rejects(session.retrySubmission(txId), /synchronized through the observed block/i);
        head = beforeRewind;
        const beforeOutage = ranges.length;
        afterRange = async () => { await mineBlock(); chainUnavailable = true; };
        await assert.rejects(session.retrySubmission(txId));
        assert.deepEqual(ranges.slice(beforeOutage), [[review.operation.scanFrom, beforeRewind], [beforeRewind + 1, beforeRewind + 1]]);
        chainUnavailable = false;
        const before = head;
        ranges.length = 0;
        // Blocks arrive during both scans. One gesture still sends exactly one copy of the proof.
        afterRange = mineBlock;
        const progress: string[] = [];
        const resend = session.retrySubmission(txId, undefined, stage => {
          progress.push(stage);
          if (stage === 'submitting') return new Promise<void>(() => {});
          return Promise.reject(new Error('The view closed'));
        });
        await assert.rejects(session.retrySubmission(txId));
        await resend;
        assert.deepEqual(progress, ['submitting', 'confirming']);
        afterRange = undefined;
        assert.deepEqual(ranges, [[review.operation.scanFrom, before], [before + 1, before + 1]]);
        assert.equal(head, before + 2);
        await advance(local);
        assert.equal(deliveredId, txId);
        head = await local.getSyncHeight();
        landed = { id: deliveredId, block: head };
        assert.deepEqual((await session.refresh()).receipt, { proposalId: review.id, txId, block: head });
        assert.equal(await local.accounts.getBalance(taker.id(), offeredToken.id()), receive.amount);
        assert.equal(await local.accounts.getBalance(taker.id(), requestedToken.id()), 100n - pay.amount);
      } else if (deliveredDuringScan || mode === 'expires during scan') {
        const before = head;
        ranges.length = 0;
        afterRange = async () => {
          if (head === before) {
            await mineBlock();
            if (deliveredDuringScan) {
              if (mode === 'consumed during scan') indexed = false;
              assert.equal(deliveredId, txId);
              landed = { id: deliveredId, block: head };
            }
          } else if (mode === 'expires during scan') head = txExpiresAt;
        };
        const expected = mode === 'included during scan' ? /already been confirmed/i
          : mode === 'consumed during scan' ? /cannot be resent/i : /expired/i;
        await assert.rejects(session.retrySubmission(txId), expected);
        afterRange = undefined;
        assert.deepEqual(ranges, [[review.operation.scanFrom, before], [before + 1, before + 1]]);
        if (deliveredDuringScan) {
          if (!indexed) {
            assert.equal(released, 1);
            assert.equal((await session.refresh()).receipt, undefined);
            indexed = true;
          }
          assert.deepEqual((await session.refresh()).receipt, { proposalId: review.id, txId, block: before + 1 });
        }
      } else if (mode === 'cancel after acceptance' || mode === 'apply failure') {
        assert.equal(deliveredId, txId);
        await advance(local);
        head = await local.getSyncHeight();
        landed = { id: deliveredId, block: head };
        // Guardian is still a candidate. Only this native session has witnessed the exact execution.
        assert.equal((await session.getOperationStatus(checkpoints[1])).status, 'pending');
        assert.deepEqual((await session.refresh()).receipt, { proposalId: review.id, txId, block: head });
      } else if (mode === 'late confirmation' || mode === 'late conflict') {
        // The RPC has already reported this height, but indexed the transaction after the first refresh.
        indexed = false;
        assert.equal((await session.refresh()).receipt, undefined);
        indexed = true;
        status = 'canonical';
        if (mode === 'late conflict') reported = unrelatedDraft;
        const snapshot = await session.refresh();
        const included = { proposalId: review.id, txId, block: landed!.block };
        assert.deepEqual(snapshot.receipt, mode === 'late confirmation' ? included : undefined);
        assert.equal(snapshot.expired, false);
        assert.deepEqual(ranges, [[review.operation.scanFrom, head], [review.operation.scanFrom, head]]);
        if (mode === 'late conflict') {
          assert.equal((await session.getOperationStatus(checkpoints[1])).status, 'unknown');
          // A disagreement keeps the original attempt available for a later read.
          reported = drafts.get(review.id)!;
          assert.deepEqual((await session.refresh()).receipt, included);
        }
      } else if (mode === 'late index') {
        // Without positive spend evidence the cursor can advance, but expiry requires a complete rescan.
        t.mock.method(local.notes, 'get', async () => undefined);
        indexed = false;
        assert.equal((await session.refresh()).receipt, undefined);
        assert.equal(released, 0, 'a missing input is not proof of consumption');
        indexed = true;
        await advance(local);
        head = await local.getSyncHeight();
        assert.equal((await session.refresh()).receipt, undefined);
        status = 'discarded';
        head = txExpiresAt + 1;
        t.mock.method(local, 'getSyncHeight', async () => head);
        const last = await session.refresh();
        assert.equal(last.expired, false);
        assert.equal(last.receipt, undefined);
        assert.deepEqual(ranges, [[review.operation.scanFrom, landed!.block], [landed!.block + 1, landed!.block + 1],
          [review.operation.scanFrom, txExpiresAt]]);
        assert.equal((await session.getOperationStatus(checkpoints[1])).status, 'unknown');
      } else if (delayedReceipt) {
        // The consumed note is visible locally before the transaction index returns its block.
        indexed = false;
        if (mode === 'refresh before index' || mode === 'refresh at expiry') {
          if (mode === 'refresh at expiry') {
            head = txExpiresAt;
            t.mock.method(local, 'getSyncHeight', async () => head);
          }
          const pending = await session.refresh();
          assert.equal(pending.retrySubmission, undefined);
          assert.equal(pending.receipt, undefined);
          assert.equal((await session.refresh()).receipt, undefined);
          if (mode === 'refresh at expiry') {
            assert.equal(status, 'candidate');
            const window = [review.operation.scanFrom, txExpiresAt];
            assert.deepEqual(ranges, [window, window], 'each refresh at expiry rereads the full signed window');
          }
        } else await assert.rejects(session.retrySubmission(txId));
        assert.equal(released, 1, 'a consumed local input precludes another delivery before the receipt is indexed');
        indexed = true;
        await assert.rejects(session.retrySubmission(txId));
        assert.deepEqual((await session.refresh()).receipt, { proposalId: review.id, txId, block: landed!.block });
        assert.deepEqual(signProposal.mock.calls.map(call => call.arguments[0]), [{
          commitment: review.id, accountId, txSummary: published.deltaPayload.txSummary.data, guardianEndpoint: network.guardianUrl,
        }]);
      } else if (mode === 'logout during retry save') {
        await assert.rejects(session.retrySubmission(txId, caller.signal), { name: 'AbortError' });
        try {
          assert.equal(caller.signal.aborted, false);
          assert.equal(saving?.aborted, true);
          await session.close();
        } finally { releaseSave(); }
      } else if (mode === 'filled by another account') {
        // The node indexed another account's fill while this device still has an authenticated unspent note.
        spentAt = ++head;
        assert.equal((await local.notes.get(noteId))?.isConsumed(), false);
        await assert.rejects(session.retrySubmission(txId), /already consumed/);
      } else if (mode === 'other executor' || mode === 'replaced') {
        if (mode === 'replaced') {
          reported = drafts.get(otherDraft.id)!;
          status = 'canonical';
        } else {
          afterRange = async () => { afterRange = undefined; await mineBlock(); status = 'canonical'; };
        }
        await assert.rejects(session.retrySubmission(txId));
        afterRange = undefined;
        assert.deepEqual((await session.refresh()).receipt, mode === 'replaced' ? undefined : { proposalId: review.id });
      } else if (mode === 'session ended' || mode === 'second failure' || mode === 'missing transaction reservation') {
        // A saved transaction may precede a failed reservation check or a lost submission reply.
        // A fresh session cannot distinguish them from the version 1 handle or recreate the proof.
        if (mode === 'missing transaction reservation') {
          await assert.rejects(session.retrySubmission(txId), /No matching transaction/);
          assert.equal((await session.refresh()).retrySubmission, undefined);
        }
        if (mode === 'second failure') {
          await assert.rejects(session.retrySubmission(txId), /without a definite outcome/);
          await assert.rejects(session.retrySubmission(txId));
        }
        lifetime.abort();
        const next = await openDevice(chain, accountFile);
        t.mock.method(MidenClient, 'create', async () => next);
        const reopened = await MidenPilotWallet.open(sessionNetwork, signingWallet, () => {});
        t.after(() => reopened.close());
        const saved = JSON.parse(JSON.stringify(checkpoints[1]));
        assert.equal(saved.version, 1);
        assert.equal((await reopened.getOperationStatus(saved)).status, 'pending');
        await assert.rejects(reopened.retrySubmission(txId));
        await assert.rejects(reopened.retryProof(), /no longer eligible/);
        assert.equal((await reopened.getOperationStatus(saved)).status, 'pending');
      } else if (mode === 'expired') {
        head = txExpiresAt;
      } else if (mode === 'expires checking checkout resend' || mode === 'expires at final resend reservation') {
        assert.deepEqual((await session.refresh()).retrySubmission, { txId, txExpiresAt });
        await assert.rejects(session.retrySubmission(txId, undefined, step => {
          if (step === 'submitting' && mode === 'expires at final resend reservation') finalReservation = true;
        }), /expired/i);
      }
      await assert.rejects(session.retrySubmission(txId));
      if (!session.signal.aborted) assert.equal((await session.refresh()).retrySubmission, undefined);
      assert.equal(walletAuth.mock.callCount(), 0);
      // If the final status is still unknown, closing invalidates and releases the retained proof.
      await session.close();
      assert.equal(released, 1, 'release the native proof exactly once, including after a retry');
      assert.deepEqual([signatures.mock.callCount(), proofs, submissions, applies, checkpoints.length],
        [1, 1, stoppedAtCheckpoint ? 0 : mode === 'resend' || mode === 'second failure' ? 2 : 1,
          mode === 'resend' || mode === 'apply failure' || mode === 'cancel after acceptance' ? 1 : 0, 2]);
    });
  }
});
