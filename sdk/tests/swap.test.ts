import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  AdviceMap, AuthSecretKey, FaucetType, Felt, FeltArray, FetchedNote, FungibleAsset, InputNote,
  MidenClient, Note, NoteAssets, NoteDetails, NoteFile, NoteMetadata, NoteRecipient, NoteScript,
  NoteStorage, NoteType, OutputNote, Poseidon2, RpcClient, TransactionSummary, Word, type AccountFile, type NoteId,
} from '@miden-sdk/miden-sdk';
import {
  buildConsumeNotesTransactionRequestFromNotes, createMultisigAccount, EcdsaSigner, executeForSummaryAtTip,
  MultisigClient, requestBoundBlockNum,
} from '@openzeppelin/miden-multisig-client';
import { GuardianHttpClient, SESSION_REQUEST_VERSION, type DeltaObject, type DeltaProposalRequest, type Signer, type SignProposalRequest } from '@openzeppelin/guardian-client';
import type { MidenSession } from '@gotty/miden';
import { MidenPilotWallet } from '@gotty/miden/miden';
import { prepareSwapOffer, reviewSwapEffects } from '../src/miden/swap.ts';
import type { OperationHandle, SwapFillOptions } from '../src/miden/types.ts';

test('a fresh Guardian account reviews and fills a private standard SWAP', async t => {
  const chain = await MidenClient.createMock();
  t.after(() => chain[Symbol.asyncDispose]());
  async function advance(client: MidenClient) {
    await client.proveBlock();
    await client.syncChain();
  }
  await chain.syncChain();
  const owner = AuthSecretKey.ecdsaWithRNG(), guardian = AuthSecretKey.ecdsaWithRNG();
  const { account: taker } = await createMultisigAccount(chain, {
    threshold: 1, signerCommitments: [owner.publicKey().toCommitment().toHex()],
    guardianCommitment: guardian.publicKey().toCommitment().toHex(), signatureScheme: 'ecdsa', storageMode: 'private',
  });
  const accountId = taker.id().toString();
  const maker = await chain.accounts.create();
  const tokenConfig = { type: FaucetType.FungibleFaucet, symbol: 'SAME', decimals: 2, maxSupply: 999_999n } as const;
  const offeredToken = await chain.accounts.create(tokenConfig);
  const requestedToken = await chain.accounts.create(tokenConfig);
  const otherToken = await chain.accounts.create(tokenConfig);
  const receive = { faucetId: offeredToken.id().toString(), amount: 10n };
  const pay = { faucetId: requestedToken.id().toString(), amount: 25n };
  const options = { accountId, approvalExpirationDelta: 40 };

  // Both approvals belong to this in-memory chain. Rebuild with the salt and block of the reviewed summary.
  async function consume(client: MidenClient, note: Note, check?: (summary: TransactionSummary) => void) {
    const { request, salt } = await buildConsumeNotesTransactionRequestFromNotes(client, [note], options);
    const summary = await executeForSummaryAtTip(client, accountId, request);
    check?.(TransactionSummary.deserialize(summary.serialize()));
    const commitment = summary.toCommitment();
    const advice = new AdviceMap();
    for (const key of [owner, guardian]) {
      const index = Poseidon2.hashElements(new FeltArray([...key.publicKey().toCommitment().toFelts(), ...commitment.toFelts()]));
      advice.insert(index, new FeltArray(key.sign(commitment).toPreparedSignature(commitment)));
    }
    const signed = await buildConsumeNotesTransactionRequestFromNotes(client, [note], {
      ...options, salt, boundBlockNum: requestBoundBlockNum(request), signatureAdviceMap: advice,
    });
    await client.transactions.submit(taker.id(), signed.request);
    await advance(client);
  }

  await chain.transactions.mint({ account: offeredToken.id(), to: maker.id(), amount: 100n, type: 'private' });
  await chain.transactions.mint({ account: requestedToken.id(), to: taker.id(), amount: 100n, type: 'private' });
  await advance(chain);
  const [makerFunds] = await chain.notes.listAvailable({ account: maker.id() });
  const [takerFunds] = await chain.notes.listAvailable({ account: taker.id() });
  await chain.transactions.consume({ account: maker.id(), notes: [makerFunds.id()!.toString()] });
  await advance(chain);
  await consume(chain, takerFunds.toNote());

  const tx = await chain.transactions.swap({
    account: maker.id(), type: 'private', paybackType: 'private',
    offer: { token: offeredToken.id(), amount: receive.amount }, request: { token: requestedToken.id(), amount: pay.amount },
  });
  const note = tx.result.executedTransaction().userOutputNotes()[0].intoFull()!;
  const noteId = note.id().toString();
  const [makerReturn] = tx.result.futureNotes();
  // A second genuine leaf in the same block distinguishes a correct proof from merely a matching height.
  const second = await chain.transactions.mint({ account: offeredToken.id(), to: taker.id(), amount: 1n, type: 'private' });
  await advance(chain);
  const record = (await chain.notes.get(noteId))!;
  const proof = record.inclusionProof()!;
  const secondId = second.result.executedTransaction().userOutputNotes()[0].id().toString();
  const otherProof = (await chain.notes.get(secondId))!.inclusionProof()!;
  const { request } = await buildConsumeNotesTransactionRequestFromNotes(chain, [note], options);
  const header = (await chain.transactions.captureAnchor(request)).blockHeader();
  assert.equal(otherProof.location().blockNum(), header.blockNum());
  assert.notEqual(otherProof.location().blockNoteTreeIndex(), proof.location().blockNoteTreeIndex());
  const rpcNote = new FetchedNote(note.id(), note.metadata(), proof);
  const network = { guardianUrl: 'https://guardian.invalid', rpcUrl: 'https://rpc.invalid',
    proverUrl: 'https://prover.invalid', tokenId: pay.faucetId };
  async function openDevice(source: MidenClient, file: AccountFile) {
    const client = await MidenClient.createMock({ serializedMockChain: Uint8Array.from(await source.serializeMockChain()) });
    t.after(() => client[Symbol.asyncDispose]());
    await client.syncChain();
    await client.accounts.import({ file });
    return client;
  }
  const accountFile = await chain.accounts.export(taker.id());
  const fresh = await openDevice(chain, accountFile);
  assert.equal(await fresh.notes.get(noteId), null);
  const untracked = await buildConsumeNotesTransactionRequestFromNotes(fresh, [note], options);
  const unauthenticated = await executeForSummaryAtTip(fresh, accountId, untracked.request);
  assert.ok(!unauthenticated.inputNotes().getNote(0).proof());

  const syncs = t.mock.method(fresh, 'syncChain');
  let lookups = 0, headers = 0;
  let visible = rpcNote;
  const rpc: Pick<RpcClient, 'getNotesById' | 'getBlockHeaderByNumber'> = {
    async getNotesById(ids) {
      lookups++;
      assert.deepEqual(ids.map(id => id.toString()), [noteId]);
      return [visible];
    },
    async getBlockHeaderByNumber(height) {
      headers++;
      assert.equal(height, header.blockNum());
      return header;
    },
  };
  function prepare(bytes: Uint8Array, confirmDisclosure: SwapFillOptions['confirmDisclosure'], id = noteId, device = fresh) {
    return prepareSwapOffer(device, rpc, network, accountId,
      { noteBytes: Uint8Array.from(bytes), noteId: id, confirmDisclosure }, new AbortController().signal);
  }
  const full = NoteFile.fromInputNote(record.toInputNote()).serialize();
  const tagged = NoteFile.fromOutputNote(OutputNote.full(note)).serialize();
  const bare = NoteFile.fromNoteDetails(new NoteDetails(note.assets(), note.recipient())).serialize();
  const expectedReturn = new Note(makerReturn.noteDetails.assets(),
    new NoteMetadata(taker.id(), NoteType.Private, makerReturn.tag), makerReturn.noteDetails.recipient());

  await t.test('disclosure can decline the quoted terms before any note lookup or local import', async () => {
    let prompted = 0;
    await assert.rejects(prepare(tagged, details => {
      prompted++;
      assert.deepEqual(details, {
        action: 'swap-fill', accountId, noteId, pay, receive,
        guardian: { url: network.guardianUrl, receives: 'full-input-note' },
        rpc: { url: network.rpcUrl, receives: 'sync-queries-and-proven-transaction', noteLookup: 'input-note-id' },
        prover: { url: network.proverUrl, receives: 'transaction-witness' }, validators: { receives: 'transaction-inputs' },
      });
      return false;
    }), /permission/i);
    assert.deepEqual([prompted, lookups, headers, syncs.mock.callCount()], [1, 0, 0, 0]);
    assert.equal(await fresh.notes.get(noteId), null);
  });

  await t.test('an ID, a public note or a return redirected under the maker tag is rejected locally', async () => {
    const fullFile = (n: Note) => NoteFile.fromInputNote(InputNote.authenticated(n, proof)).serialize();
    const publicOffer = new Note(note.assets(), new NoteMetadata(maker.id(), NoteType.Public, note.metadata().tag()), note.recipient());
    const switchedIssuer = new Note(new NoteAssets([new FungibleAsset(otherToken.id(), receive.amount)]),
      note.metadata(), note.recipient());
    const slots = note.recipient().storage().items();
    const wrongTarget = new NoteRecipient(makerReturn.noteDetails.recipient().serialNum(), NoteScript.p2id(),
      new NoteStorage(new FeltArray([taker.id().suffix(), taker.id().prefix(), new Felt(0n), new Felt(0n)])));
    const wrongSlots = [...slots.slice(0, 8), ...wrongTarget.digest().toFelts(), ...slots.slice(12)];
    const recipient = new NoteRecipient(note.recipient().serialNum(), NoteScript.swap(), new NoteStorage(new FeltArray(wrongSlots)));
    const redirected = new Note(note.assets(), note.metadata(), recipient);
    const publicSlots = [...slots];
    publicSlots[12] = new Felt(BigInt(NoteType.Public));
    const publicReturn = new Note(note.assets(), note.metadata(),
      new NoteRecipient(note.recipient().serialNum(), NoteScript.swap(), new NoteStorage(new FeltArray(publicSlots))));
    let prompts = 0;
    for (const [bytes, id, reason] of [
      [NoteFile.fromNoteId(note.id()).serialize(), noteId, /no swap offer details/i],
      [fullFile(switchedIssuer), noteId, /offer ID or metadata/i],
      [fullFile(publicOffer), publicOffer.id().toString(), /offer ID or metadata/i],
      [fullFile(redirected), redirected.id().toString(), /does not target the maker/i],
      [fullFile(publicReturn), publicReturn.id().toString(), /private return note/i],
    ] as const) {
      await assert.rejects(prepare(bytes, () => { prompts++; return true; }, id), reason);
    }
    assert.deepEqual([prompts, lookups, headers, syncs.mock.callCount()], [0, 0, 0, 0]);
    assert.equal(await fresh.notes.get(noteId), null);
  });

  await t.test('a changed amount and a genuine proof for the adjacent leaf cannot authenticate the file', async () => {
    const assets = new NoteAssets([new FungibleAsset(offeredToken.id(), receive.amount + 1n)]);
    const changed = NoteFile.fromExpectedNote(new NoteDetails(assets, note.recipient()), note.metadata().tag(), 0);
    await assert.rejects(prepare(changed.serialize(), () => true), /commitment/i);
    visible = new FetchedNote(note.id(), note.metadata(), otherProof);
    await assert.rejects(prepare(tagged, () => true), /proof/i);
    visible = rpcNote;
    assert.equal(await fresh.notes.get(noteId), null);
  });

  await t.test('a recovered Guardian session shares only the selected offer when other private drafts exist', async t => {
    const device = await openDevice(chain, accountFile);
    const account = (await device.accounts.get(accountId))!;
    const signer = new EcdsaSigner(owner);
    const now = new Date().toISOString();
    const commitment = account.to_commitment().toHex();
    const state = { accountId, commitment, stateJson: { data: Buffer.from(account.serialize()).toString('base64') },
      createdAt: now, updatedAt: now };
    const drafts = new Map<string, DeltaObject>();
    let changedMetadata: DeltaObject['deltaPayload']['metadata'];
    const guardianApi = GuardianHttpClient.prototype;
    // The local Guardian holds pending wire responses. Its clients generate and verify the actual proposals.
    t.mock.method(guardianApi, 'getStatus', async () => ({ status: 'ok', environment: 'testnet', version: '0.20.0',
      sessions: { requestAuthVersion: SESSION_REQUEST_VERSION } }));
    t.mock.method(guardianApi, 'lookupAccountByKeyCommitment', async () => ({ accounts: [{ accountId }] }));
    t.mock.method(guardianApi, 'getState', async () => state);
    t.mock.method(guardianApi, 'getStateTail', async () => ({ state, queue: [], acceptsSubmissions: true }));
    t.mock.method(guardianApi, 'getCanonicalNonce', async () => ({ nonce: Number(account.nonce().asInt()), commitment }));
    t.mock.method(guardianApi, 'getDeltaProposals', async () => [...drafts.values()]);
    t.mock.method(guardianApi, 'getDeltaProposal', async (_account: string, id: string) => {
      const draft = drafts.get(id)!;
      return changedMetadata ? { ...draft, deltaPayload: { ...draft.deltaPayload, metadata: changedMetadata } } : draft;
    });
    t.mock.method(guardianApi, 'pushDeltaProposal', async ({ accountId, nonce, deltaPayload }: DeltaProposalRequest) => {
      const proposed = TransactionSummary.deserialize(Uint8Array.from(Buffer.from(deltaPayload.txSummary.data, 'base64')));
      const id = proposed.toCommitment().toHex();
      const delta: DeltaObject = { accountId, nonce, deltaPayload, prevCommitment: commitment,
        status: { status: 'pending', timestamp: now, proposerId: signer.commitment, cosignerSigs: [] } };
      drafts.set(id, delta);
      return { commitment: id, delta };
    });
    t.mock.method(MultisigClient.prototype, 'startSession', async () => {});
    t.mock.method(MultisigClient.prototype, 'endSession', async () => true);
    t.mock.method(RpcClient.prototype, 'syncNotes', async () => ({ notes: () => [] }));
    const approvals = t.mock.method(signer, 'signCommitment', () => { throw new Error('Review requested a signature'); });
    // Guardian 0.20 calls Word.free() when reading a summary's bound block. Node's native words are GC-owned.
    if (typeof Word.prototype.free !== 'function') {
      Object.defineProperty(Word.prototype, 'free', { value() {}, configurable: true });
      t.after(() => { Reflect.deleteProperty(Word.prototype, 'free'); });
    }
    const previous = await new MultisigClient(chain, {
      guardianEndpoint: network.guardianUrl, midenRpcEndpoint: network.rpcUrl,
    }).load(accountId, signer);
    const otherDraft = await previous.createConsumeNotesProposal([secondId], { approvalExpirationDelta: 32 });
    const earlierOffer = await previous.createConsumeNotesProposal([noteId], { approvalExpirationDelta: 32 });
    const otherNote = (await chain.notes.get(secondId))!.toNote();
    const otherFetched = new FetchedNote(otherNote.id(), otherNote.metadata(), otherProof);
    const lookedUp: string[] = [];
    t.mock.method(RpcClient.prototype, 'getNotesById', async (ids: NoteId[]) => ids.map(id => {
      lookedUp.push(id.toString());
      return id.toString() === noteId ? rpcNote : otherFetched;
    }));
    t.mock.method(RpcClient.prototype, 'getBlockHeaderByNumber', async () => header);
    t.mock.method(MidenClient, 'create', async () => device);
    const session = await MidenPilotWallet.open({ ...network, tokenId: (await device.feeFaucetId()).toString() }, signer, () => {});
    t.after(() => session.close());
    const transfer = await session.prepareSend({ to: maker.id().toString(), faucetId: pay.faucetId, amount: 1n });
    session.cancelReview(transfer.id);
    assert.deepEqual(lookedUp, []);
    const fill = () => session.prepareSwapFill({ noteId, noteBytes: Uint8Array.from(full),
      confirmDisclosure: details => details.noteId === noteId });
    // The exported response must still describe the offer that passed the list filter.
    changedMetadata = drafts.get(otherDraft.id)!.deltaPayload.metadata;
    await assert.rejects(fill(), /stored proposal differs/i);
    assert.deepEqual(lookedUp, [noteId]);
    changedMetadata = undefined;
    assert.equal((await fill()).id, earlierOffer.id);
    assert.deepEqual(lookedUp, [noteId, noteId]);
    assert.equal(approvals.mock.callCount(), 0);
    assert.ok((await device.notes.get(noteId))?.isAuthenticated());
    assert.equal(await device.notes.get(secondId), null);

    // Independent devices start at the same funded MockChain state. Only the submission transport and
    // Guardian's HTTP responses are controlled; each device signs, executes and proves its actual fill.
    const originalDraft = drafts.get(earlierOffer.id)!;
    for (const mode of ['resend', 'lost response', 'other executor', 'replaced', 'second failure', 'apply failure', 'expired', 'session ended', 'checkpoint failure', 'rejected'] as const) {
      await t.test(`explicit proof submission recovery: ${mode}`, async t => {
        drafts.set(earlierOffer.id, originalDraft);
        const local = await openDevice(chain, accountFile);
        const signingWallet = new EcdsaSigner(owner), ack = new EcdsaSigner(guardian);
        const signatures = t.mock.method(signingWallet, 'signCommitment');
        const walletAuth = t.mock.method(signingWallet, 'signAccountIdWithTimestamp');
        let guarded!: Signer, requestAuth = false;
        t.mock.method(MultisigClient.prototype, 'startSession', async (signer: Signer) => { guarded = signer; });
        const checkpoints: OperationHandle[] = [];
        const lifetime = new AbortController();
        t.mock.method(MidenClient, 'create', async () => local);
        let status: 'candidate' | 'retained' | 'canonical' = 'candidate', chainUnavailable = false;
        let reported = originalDraft;
        let base = commitment;
        t.mock.method(guardianApi, 'getCanonicalNonce', async () => {
          if (requestAuth) await guarded.signAccountIdWithTimestamp(accountId, Date.now());
          return { nonce: Number(account.nonce().asInt()), commitment: base };
        });
        t.mock.method(guardianApi, 'getDeltaHistory', async () => ({ entries: [] }));
        t.mock.method(guardianApi, 'getDelta', async () => ({ ...reported, status: { status, timestamp: now } }));
        t.mock.method(guardianApi, 'signDeltaProposal', async ({ signature }: SignProposalRequest) => {
          const delta = { ...originalDraft, status: { status: 'pending' as const, timestamp: now, proposerId: signingWallet.commitment,
            cosignerSigs: [{ signerId: signingWallet.commitment, signature, timestamp: now }] } };
          drafts.set(earlierOffer.id, delta);
          return delta;
        });
        t.mock.method(guardianApi, 'pushDelta', async () => ({ accountId, nonce: originalDraft.nonce,
          ackSig: await ack.signCommitment(earlierOffer.id), ackPubkey: ack.publicKey, ackScheme: ack.scheme }));
        let deliveredId: string | undefined, landed: { id: string; block: number } | undefined;
        let indexed = true, head = header.blockNum(), advanceAfterRead = false;
        t.mock.method(RpcClient.prototype, 'getBlockHeaderByNumber', async (requested?: number) => {
          if (requested !== undefined) return header;
          const current = head;
          if (advanceAfterRead) { head++; advanceAfterRead = false; }
          return { blockNum: () => current };
        });
        t.mock.method(RpcClient.prototype, 'syncTransactions', async (from: number, to: number) => {
          if (chainUnavailable) throw new Error('RPC unavailable');
          const found = landed;
          return indexed && found && found.block >= from && found.block <= to ? [{ id: () => ({ toHex: () => found.id }),
            accountId: () => taker.id(), blockNum: () => found.block }] : [];
        });
        const execute = local.transactions.executeRequest.bind(local.transactions);
        let proofs = 0, submissions = 0, applies = 0;
        t.mock.method(local.transactions, 'executeRequest', async (...args: Parameters<typeof execute>) => {
          const executed = await execute(...args);
          const prove = executed.prove.bind(executed);
          t.mock.method(executed, 'prove', async () => {
            proofs++;
            const proven = await prove(); // MockChain's prover, with no remote connection.
            const submit = proven.submit.bind(proven);
            const id = proven.proof.id().toHex();
            assert.equal(proven.result.id().toHex(), id);
            t.mock.method(proven, 'submit', async () => {
              submissions++;
              if (mode === 'rejected') throw new Error('Invalid transaction proof');
              const unknown = new Error(`failed to submit proven transaction: submission of transaction ${id} came back without a definite outcome, so the node may or may not have accepted it`);
              if (mode === 'second failure' || (submissions === 1 && mode !== 'lost response' && mode !== 'apply failure')) throw unknown;
              const accepted = await submit();
              deliveredId = id;
              if (mode === 'lost response') {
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
        const session: MidenSession = await MidenPilotWallet.open(sessionNetwork, signingWallet, () => {}, undefined,
          { signal: lifetime.signal, onOperationUpdate: handle => {
            checkpoints.push(structuredClone(handle));
            if (mode === 'checkpoint failure' && handle.txId) throw new Error('Could not save transaction');
          } });
        t.after(() => session.close());
        const review = await session.prepareSwapFill({ noteId, noteBytes: Uint8Array.from(full), confirmDisclosure: () => true });
        const reason = mode === 'apply failure' ? /local store failed/i : mode === 'checkpoint failure' ? /could not save/i :
          mode === 'rejected' ? /invalid transaction proof/i : /without a definite outcome/i;
        await assert.rejects(session.authorize(review.id), reason);
        assert.equal(checkpoints.length, 2);
        const { txId, txExpiresAt } = checkpoints[1];
        assert.ok(txId && txExpiresAt !== undefined);
        assert.deepEqual(checkpoints, [review.operation, { ...review.operation, txId, txExpiresAt }]);
        if (mode === 'resend' || mode === 'second failure' || mode === 'expired' || mode === 'session ended') {
          assert.deepEqual((await session.refresh()).retrySubmission, { txId, txExpiresAt });
        }
        if (mode === 'resend') {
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
          advanceAfterRead = true;
          await assert.rejects(session.retrySubmission(txId), /chain moved/i);
          await advance(local);
          assert.equal(await local.getSyncHeight(), head);
          const resend = session.retrySubmission(txId);
          await assert.rejects(session.retrySubmission(txId));
          await resend;
          await advance(local);
          assert.equal(deliveredId, txId);
          head = await local.getSyncHeight();
          landed = { id: deliveredId, block: head };
          assert.deepEqual((await session.refresh()).receipt, { proposalId: review.id, txId, block: head });
          assert.equal(await local.accounts.getBalance(taker.id(), offeredToken.id()), receive.amount);
          assert.equal(await local.accounts.getBalance(taker.id(), requestedToken.id()), 100n - pay.amount);
        } else if (mode === 'lost response') {
          // The consumed note is visible locally before the transaction index returns its block.
          indexed = false;
          await assert.rejects(session.retrySubmission(txId));
          indexed = true;
          await assert.rejects(session.retrySubmission(txId));
          assert.deepEqual((await session.refresh()).receipt, { proposalId: review.id, txId, block: landed!.block });
        } else if (mode === 'second failure') {
          await assert.rejects(session.retrySubmission(txId), /without a definite outcome/);
        } else if (mode === 'other executor' || mode === 'replaced') {
          if (mode === 'replaced') reported = drafts.get(otherDraft.id)!;
          status = 'canonical';
          await assert.rejects(session.retrySubmission(txId));
          assert.deepEqual((await session.refresh()).receipt, mode === 'replaced' ? undefined : { proposalId: review.id });
        } else if (mode === 'session ended') {
          lifetime.abort();
          const next = await openDevice(chain, accountFile);
          t.mock.method(MidenClient, 'create', async () => next);
          const reopened = await MidenPilotWallet.open(sessionNetwork, signingWallet, () => {});
          t.after(() => reopened.close());
          assert.equal((await reopened.getOperationStatus(checkpoints[1])).status, 'pending');
          await assert.rejects(reopened.retrySubmission(txId));
        } else if (mode === 'expired') {
          head = txExpiresAt;
        }
        await assert.rejects(session.retrySubmission(txId));
        if (!session.signal.aborted) assert.equal((await session.refresh()).retrySubmission, undefined);
        assert.equal(walletAuth.mock.callCount(), 0);
        assert.deepEqual([signatures.mock.callCount(), proofs, submissions, applies, checkpoints.length],
          [1, 1, mode === 'checkpoint failure' ? 0 : mode === 'resend' || mode === 'second failure' ? 2 : 1,
            mode === 'resend' || mode === 'apply failure' ? 1 : 0, 2]);
      });
    }
  });

  await t.test('both file kinds bind an authenticated fill to the maker’s private return and the two vault changes', async () => {
    const location = proof.location();
    const expected = { noteId, makerId: maker.id().toString(), pay, receive, paybackNoteId: expectedReturn.id().toString(),
      inclusion: { block: location.blockNum(), index: location.blockNoteTreeIndex() } };
    for (const bytes of [bare, tagged]) {
      const device = await openDevice(chain, accountFile);
      assert.deepEqual(await prepare(bytes, () => true, noteId, device), expected);
      assert.ok((await device.notes.get(noteId))?.isAuthenticated());
    }
    const offer = await prepare(full, () => true);
    assert.deepEqual(offer, expected);
    const imported = (await fresh.notes.get(noteId))!;
    assert.ok(imported.isAuthenticated());
    assert.throws(() => reviewSwapEffects(unauthenticated, accountId, pay.faucetId, offer));
    await consume(fresh, imported.toNote(), summary => {
      const [actual] = summary.outputNotes().notes();
      assert.ok(actual.intoFull() == null);
      assert.equal(actual.id().toString(), expected.paybackNoteId);
      assert.equal(reviewSwapEffects(summary, accountId, pay.faucetId, offer), 0n);
      const wrongReturn = new Note(new NoteAssets([new FungibleAsset(offeredToken.id(), pay.amount)]),
        expectedReturn.metadata(), expectedReturn.recipient());
      for (const changes of [
        { paybackNoteId: wrongReturn.id().toString() }, { pay: { ...pay, amount: pay.amount - 1n } },
        { receive: { faucetId: otherToken.id().toString(), amount: receive.amount } },
        { inclusion: { ...expected.inclusion, index: otherProof.location().blockNoteTreeIndex() } },
      ]) assert.throws(() => reviewSwapEffects(summary, accountId, pay.faucetId, { ...offer, ...changes }));
    });
    assert.equal(await fresh.accounts.getBalance(taker.id(), offeredToken.id()), receive.amount);
    assert.equal(await fresh.accounts.getBalance(taker.id(), requestedToken.id()), 100n - pay.amount);
    await assert.rejects(prepare(full, () => true), /already been filled/i);

    const makerDevice = await openDevice(fresh, await chain.accounts.export(maker.id()));
    await makerDevice.notes.import(NoteFile.fromExpectedNote(makerReturn.noteDetails, makerReturn.tag, expected.inclusion.block));
    await makerDevice.syncChain();
    assert.ok((await makerDevice.notes.get(offer.paybackNoteId))?.isAuthenticated());
    await makerDevice.transactions.consume({ account: maker.id(), notes: [offer.paybackNoteId] });
    await advance(makerDevice);
    assert.equal(await makerDevice.accounts.getBalance(maker.id(), requestedToken.id()), pay.amount);
  });
});
