import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { bytesToHex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import {
  AccountId, AdviceMap, AuthSecretKey, FaucetType, Felt, FeltArray, FetchedNote, FungibleAsset, InputNote,
  MidenClient, Note, NoteAssets, NoteAttachment, NoteDetails, NoteFile, NoteInclusionProof, NoteMetadata, NoteRecipient, NoteScript,
  NoteStorage, NoteTag, NoteType, OutputNote, Poseidon2, RpcClient, TransactionId, TransactionProver, TransactionSummary, VaultAsset, Word, type AccountFile, type NoteId,
} from '@miden-sdk/miden-sdk';
import {
  buildConsumeNotesTransactionRequestFromNotes, buildP2idTransactionRequest, createMultisigAccount, EcdsaSigner, executeForSummaryAtTip,
  GuardianSession, Multisig, MultisigClient, requestBoundBlockNum, WebCryptoSessionKey,
} from '@openzeppelin/miden-multisig-client';
import {
  GuardianHttpClient, GuardianHttpError, SESSION_REQUEST_VERSION, type DeltaObject, type DeltaProposalRequest,
  type ExecutionDelta, type Signer, type SignProposalRequest,
} from '@openzeppelin/guardian-client';
import { ApprovalPublicationError, PrivateClaimUnavailableError, connectMiden, fromEip1193, fromTypedDataSigner, type MidenSession, type NonFungibleAsset, type PrivateFungibleNoteFile, type PrivateNonFungibleNoteFile, type PrivateNoteFile, type SwapOfferFiles } from '@gotty/miden';
import { MidenPilotWallet } from '@gotty/miden/miden';
import { openPayments } from '../guides/first-payment.ts';
import { mintNonFungibleFixture } from './helpers/non-fungible-funding.ts';
import { inspectCheckoutSwap } from '../src/miden/checkout-swap.ts';
import { transactionIdFromDelta } from '../src/miden/transaction-id.ts';
import { prepareSwapOffer, reviewSwapEffects } from '../src/miden/swap.ts';
import type { OperationHandle, SwapFillOptions } from '../src/miden/types.ts';

function useLocalProver(t: TestContext, device: MidenClient, expectedEndpoint?: string) {
  const execute = device.transactions.executeRequest.bind(device.transactions);
  t.mock.method(device.transactions, 'executeRequest', async (...args: Parameters<typeof execute>) => {
    const executed = await execute(...args);
    const prove = executed.prove.bind(executed);
    t.mock.method(executed, 'prove', (options?: Parameters<typeof prove>[0]) => {
      if (expectedEndpoint) assert.equal(options?.prover?.endpoint(), expectedEndpoint);
      return prove({ prover: TransactionProver.newLocalProver() });
    });
    return executed;
  });
}

function unavailableWorker(t: TestContext) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'Worker');
  Object.defineProperty(globalThis, 'Worker', { configurable: true, value: class {
    constructor() { throw new Error('Proof worker unavailable on this device'); }
  } });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'Worker', previous);
    else Reflect.deleteProperty(globalThis, 'Worker');
  });
}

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
  const nextPayout = await chain.transactions.mint({ account: otherToken.id(), to: taker.id(), amount: 2n, type: 'private' });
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
  const services = { ...network, prover: { url: network.proverUrl, receives: 'transaction-witness' as const } };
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
    return prepareSwapOffer(device, rpc, services, accountId,
      { noteBytes: Uint8Array.from(bytes), noteId: id, confirmDisclosure }, new AbortController().signal);
  }
  const full = NoteFile.fromInputNote(record.toInputNote()).serialize();
  const tagged = NoteFile.fromOutputNote(OutputNote.full(note)).serialize();
  const bare = NoteFile.fromNoteDetails(new NoteDetails(note.assets(), note.recipient())).serialize();
  const expectedReturn = new Note(makerReturn.noteDetails.assets(),
    new NoteMetadata(taker.id(), NoteType.Private, makerReturn.tag), makerReturn.noteDetails.recipient());

  await t.test('offline checkout binds the offer, price and private return before the host can approve', () => {
    const makerId = maker.id().toString(), returnId = expectedReturn.id().toString();
    const changedPrice = new NoteAssets([new FungibleAsset(requestedToken.id(), pay.amount + 1n)]);
    const wrongReturn = new Note(changedPrice, expectedReturn.metadata(), expectedReturn.recipient()).id().toString();
    const anotherPayer = new Note(expectedReturn.assets(), new NoteMetadata(maker.id(), NoteType.Private, makerReturn.tag),
      expectedReturn.recipient()).id().toString();
    for (const source of [full, tagged, bare]) {
      const bytes = Uint8Array.from(source);
      const inspected = inspectCheckoutSwap(bytes, noteId, accountId);
      bytes.fill(0);
      assert.deepEqual(inspected.pay, pay);
      assert.deepEqual(inspected.receive, receive);
      assert.ok(inspected.verifyReturn(makerId, returnId));
      assert.equal(inspected.verifyReturn(accountId, returnId), false);
      assert.equal(inspected.verifyReturn(makerId, anotherPayer), false);
      assert.equal(inspected.verifyReturn(makerId, wrongReturn), false);
      assert.equal(inspected.verifyReturn('invalid', returnId), false);
      const extra = Uint8Array.from([...source, 0xa2, 0x06, 0x03, 1, 2, 3]);
      assert.throws(() => inspectCheckoutSwap(extra, noteId, accountId), /canonical encoding/i);
    }
    // Expected files omit the maker. Substituting either the registered offer or its price must fail when that maker becomes known.
    const changedOffer = NoteFile.fromExpectedNote(new NoteDetails(new NoteAssets([new FungibleAsset(offeredToken.id(), receive.amount + 1n)]),
      note.recipient()), note.metadata().tag(), 0);
    const alteredPrice = inspectCheckoutSwap(changedOffer.serialize(), noteId, accountId);
    assert.equal(alteredPrice.receive.amount, receive.amount + 1n);
    assert.equal(alteredPrice.verifyReturn(makerId, returnId), false);
    assert.equal(inspectCheckoutSwap(tagged, secondId, accountId).verifyReturn(makerId, returnId), false);
    assert.throws(() => inspectCheckoutSwap(full, secondId, accountId), /offer ID/i);
    assert.throws(() => inspectCheckoutSwap(NoteFile.fromNoteId(note.id()).serialize(), noteId, accountId), /no offer details/i);
    assert.throws(() => inspectCheckoutSwap(NoteFile.fromOutputNote(OutputNote.full(expectedReturn)).serialize(), returnId, accountId), /standard SWAP/i);
    const wrongTag = new NoteTag((note.metadata().tag().asU32() ^ 1) >>> 0);
    const badHint = NoteFile.fromExpectedNote(new NoteDetails(note.assets(), note.recipient()), wrongTag, 0).serialize();
    assert.throws(() => inspectCheckoutSwap(badHint, noteId, accountId), /file tag/i);
    const attached = Note.withAttachments(note.assets(), note.metadata(), note.recipient(), [new NoteAttachment()]);
    const attachedId = attached.id().toString();
    for (const [invalid, reason] of [
      [attached, /metadata/i],
      [new Note(note.assets(), new NoteMetadata(maker.id(), NoteType.Public, note.metadata().tag()), note.recipient()), /metadata/i],
      [new Note(note.assets(), new NoteMetadata(maker.id(), NoteType.Private, wrongTag), note.recipient()), /metadata/i],
      [new Note(note.assets(), new NoteMetadata(taker.id(), NoteType.Private, note.metadata().tag()), note.recipient()), /target the maker/i],
    ] as const) {
      const wrapped = NoteFile.fromInputNote(InputNote.authenticated(invalid, proof)).serialize();
      assert.throws(() => inspectCheckoutSwap(wrapped, invalid.id().toString(), accountId), reason);
    }
    assert.equal(inspectCheckoutSwap(tagged, attachedId, accountId).verifyReturn(makerId, returnId), false);
  });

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

  await t.test('a recovered session scopes private reads and publishes only authorized reviews', async t => {
    const device = await openDevice(chain, accountFile);
    const account = (await device.accounts.get(accountId))!;
    const signer = new EcdsaSigner(owner);
    const now = new Date().toISOString();
    const commitment = account.to_commitment().toHex();
    const state = { accountId, commitment, stateJson: { data: Buffer.from(account.serialize()).toString('base64') },
      createdAt: now, updatedAt: now };
    const drafts = new Map<string, DeltaObject>();
    let changedMetadata: DeltaObject['deltaPayload']['metadata'];
    let loseWriteAndRead = false, loseRead = false, loseApprovalResponse = false;
    let acceptsSubmissions = true, pauseWhileSigning = false;
    const signedBy = signer.signCommitment.bind(signer);
    let losePreflight = false;
    const guardianApi = GuardianHttpClient.prototype;
    const publishOverHttp = guardianApi.pushDeltaProposal;
    // The local Guardian holds pending wire responses. Its clients generate and verify the actual proposals.
    t.mock.method(guardianApi, 'getStatus', async () => ({ status: 'ok', environment: 'testnet', version: '0.20.0',
      sessions: { requestAuthVersion: SESSION_REQUEST_VERSION } }));
    t.mock.method(guardianApi, 'lookupAccountByKeyCommitment', async () => ({ accounts: [{ accountId }] }));
    t.mock.method(guardianApi, 'getState', async () => state);
    t.mock.method(guardianApi, 'getStateTail', async () => ({ state, queue: [], acceptsSubmissions }));
    t.mock.method(guardianApi, 'getCanonicalNonce', async () => {
      if (losePreflight) { losePreflight = false; throw new Error('Account status unavailable'); }
      return { nonce: Number(account.nonce().asInt()), commitment };
    });
    const listings = t.mock.method(guardianApi, 'getDeltaProposals', async () => [...drafts.values()]);
    t.mock.method(guardianApi, 'getDeltaProposal', async (_account: string, id: string) => {
      if (loseRead) { loseRead = false; throw new Error('Read response lost'); }
      const draft = drafts.get(id);
      if (!draft) throw new GuardianHttpError(404, 'Not found', JSON.stringify({
        code: 'proposal_not_found', message: 'Unknown proposal', meta: { retryable: false },
      }));
      return changedMetadata ? { ...draft, deltaPayload: { ...draft.deltaPayload, metadata: changedMetadata } } : draft;
    });
    const post = t.mock.method(guardianApi, 'pushDeltaProposal', async ({ accountId, nonce, deltaPayload }: DeltaProposalRequest) => {
      const proposed = TransactionSummary.deserialize(Uint8Array.from(Buffer.from(deltaPayload.txSummary.data, 'base64')));
      const id = proposed.toCommitment().toHex();
      const delta: DeltaObject = drafts.get(id) ?? { accountId, nonce, deltaPayload, prevCommitment: deltaPayload.baseCommitment ?? commitment,
        status: { status: 'pending', timestamp: now, proposerId: signer.commitment,
          cosignerSigs: deltaPayload.signatures.map(entry => ({ ...entry, timestamp: now })) } };
      drafts.set(id, delta);
      if (loseWriteAndRead) {
        loseWriteAndRead = false; loseRead = true;
        throw new Error('Creation response lost');
      }
      return { commitment: id, delta };
    });
    const put = t.mock.method(guardianApi, 'signDeltaProposal', async (request: SignProposalRequest) => {
      const delta = drafts.get(request.commitment)!;
      assert.equal(delta.accountId, request.accountId);
      assert.equal(delta.status.status, 'pending');
      delta.status.cosignerSigs = [{ signerId: signer.commitment, signature: request.signature, timestamp: now }];
      if (loseApprovalResponse) {
        loseApprovalResponse = false;
        throw new GuardianHttpError(409, 'Conflict', JSON.stringify({
          code: 'proposal_already_signed', message: 'Approval recorded', meta: { retryable: false },
        }));
      }
      return delta;
    });
    t.mock.method(MultisigClient.prototype, 'startSession', async () => {});
    t.mock.method(MultisigClient.prototype, 'endSession', async () => true);
    t.mock.method(RpcClient.prototype, 'syncNotes', async () => ({ notes: () => [] }));
    let walletAllowed = false;
    const approvals = t.mock.method(signer, 'signCommitment', async (id: string) => {
      if (!walletAllowed) throw new Error('Wallet declined');
      if (pauseWhileSigning) acceptsSubmissions = false;
      return signedBy(id);
    });
    // Guardian 0.20 calls Word.free() when reading a summary's bound block. Node's native words are GC-owned.
    if (typeof Word.prototype.free !== 'function') {
      Object.defineProperty(Word.prototype, 'free', { value() {}, configurable: true });
      t.after(() => { Reflect.deleteProperty(Word.prototype, 'free'); });
    }
    const previous = await new MultisigClient(chain, {
      guardianEndpoint: network.guardianUrl, midenRpcEndpoint: network.rpcUrl,
    }).load(accountId, new EcdsaSigner(owner));
    const otherDraft = await previous.createConsumeNotesProposal([secondId], { approvalExpirationDelta: 32 });
    const earlierOffer = await previous.createConsumeNotesProposal([noteId], { approvalExpirationDelta: 32 });
    const otherNote = (await chain.notes.get(secondId))!.toNote();
    const otherFetched = new FetchedNote(otherNote.id(), otherNote.metadata(), otherProof);
    const lookedUp: string[] = [];
    t.mock.method(RpcClient.prototype, 'getNotesById', async (ids: NoteId[]) => ids.flatMap(id => {
      lookedUp.push(id.toString());
      if (id.toString() === noteId) return [rpcNote];
      return id.toString() === secondId ? [otherFetched] : [];
    }));
    t.mock.method(RpcClient.prototype, 'getBlockHeaderByNumber', async () => header);
    t.mock.method(MidenClient, 'create', async () => device);
    let allowJournal = false;
    const session = await MidenPilotWallet.open({ ...network, tokenId: (await device.feeFaucetId()).toString() },
      signer, () => {}, () => {}, { onOperationUpdate: () => { if (!allowJournal) throw new Error('Journal unavailable'); } });
    t.after(() => session.close());
    for (const boundary of ['disclosure', 'offer lookup', 'account preflight', 'proposal listing', 'preview height', 'local preview'] as const) {
      await t.test(`ending a private fill during ${boundary} stops the review at that boundary`, async t => {
        const local = await openDevice(chain, accountFile);
        t.mock.method(MidenClient, 'create', async () => local);
        const wallet = await MidenPilotWallet.open({ ...network, tokenId: session.tokenId }, signer, () => {}, () => {});
        t.after(() => wallet.close());
        const grant = new AbortController();
        let reached!: () => void, release!: () => void;
        const started = new Promise<void>(resolve => { reached = resolve; });
        const pending = new Promise<void>(resolve => { release = resolve; });
        async function pause(at: typeof boundary) {
          if (at === boundary) { reached(); await pending; }
        }
        const lookup = t.mock.method(RpcClient.prototype, 'getNotesById', async () => { await pause('offer lookup'); return [rpcNote]; });
        const block = t.mock.method(RpcClient.prototype, 'getBlockHeaderByNumber', async () => header);
        const tail = guardianApi.getStateTail;
        t.mock.method(guardianApi, 'getStateTail', async function (this: GuardianHttpClient, id: string) {
          await pause('account preflight'); return tail.call(this, id);
        });
        const list = t.mock.method(guardianApi, 'getDeltaProposals', async () => { await pause('proposal listing'); return [...drafts.values()]; });
        const exported = t.mock.method(guardianApi, 'getDeltaProposal');
        let built = false;
        const build = local.feeAwareTransactionRequestBuilder.bind(local);
        t.mock.method(local, 'feeAwareTransactionRequestBuilder', async (...args: Parameters<typeof build>) => {
          const result = await build(...args);
          built = true;
          return result;
        });
        const height = local.getSyncHeight.bind(local);
        t.mock.method(local, 'getSyncHeight', async () => { if (built) await pause('preview height'); return height(); });
        const preview = local.transactions.preview.bind(local.transactions);
        const executed = t.mock.method(local.transactions, 'preview', async (...args: Parameters<typeof preview>) => {
          await pause('local preview'); return preview(...args);
        });
        t.mock.method(guardianApi, 'getDeltaHistory', async () => ({ entries: [] }));
        const fill = wallet.prepareSwapFill({
          noteId, noteBytes: full, signal: grant.signal, reusePendingProposal: boundary !== 'local preview' && boundary !== 'preview height',
          confirmDisclosure: async () => { await pause('disclosure'); return true; },
        });
        await started;
        grant.abort();
        try {
          const outcome = await Promise.race([fill.catch(error => error), new Promise(resolve => setImmediate(() => resolve('still waiting')))]);
          assert.equal((outcome as Error).name, 'AbortError');
        } finally { release(); await fill.catch(() => {}); }
        // Account reads queue behind the native work, even after the caller received its abort.
        await wallet.getHistory();
        assert.equal(lookup.mock.callCount(), boundary === 'disclosure' ? 0 : 1);
        const imported = boundary !== 'disclosure' && boundary !== 'offer lookup';
        assert.equal(block.mock.callCount(), imported ? 1 : 0);
        assert.equal(list.mock.callCount(), boundary === 'proposal listing' ? 1 : 0);
        assert.equal(exported.mock.callCount(), 0);
        assert.equal(executed.mock.callCount(), boundary === 'local preview' ? 1 : 0);
        assert.equal(Boolean(await local.notes.get(noteId)), imported);
      });
    }

    await t.test('a private non-fungible claim checks the order before disclosing the note ID', async t => {
      const ownerId = account.id();
      const recipient = NoteRecipient.fromScript(NoteScript.p2id(), new NoteStorage(new FeltArray([
        ownerId.suffix(), ownerId.prefix(), new Felt(12n), new Felt(34n),
      ])));
      const metadata = new NoteMetadata(maker.id(), NoteType.Private, NoteTag.withAccountTarget(ownerId));
      function piece(issuerId: string, last = 9_007_199_254_740_993n) {
        const issuer = AccountId.fromHex(issuerId);
        return VaultAsset.nonFungible({
          key: new Word(BigUint64Array.of(42n, 0n, issuer.suffix().asInt() | 1n, issuer.prefix().asInt())),
          value: new Word(BigUint64Array.of(42n, 0n, 1n, last)),
        });
      }
      const terms = (asset: VaultAsset) => ({ issuerId: asset.faucetId().toString(),
        vaultKey: asset.vaultKey().toHex(), value: asset.intoWord().toHex() });
      const supplied = (assets: VaultAsset[]) => {
        const note = new Note(new NoteAssets(assets), metadata, recipient);
        return { noteBytes: Uint8Array.from(note.serialize()), noteId: note.id().toString() };
      };
      const issuer = '0x3817b63f2cbdd551387e905c7b1a86';
      const original = piece(issuer), expectedAsset = terms(original), input = supplied([original]);
      const changed = terms(piece(issuer, 9_007_199_254_740_992n));
      assert.equal(changed.vaultKey, expectedAsset.vaultKey);
      const lookup = t.mock.method(RpcClient.prototype, 'getNotesById', async (ids: NoteId[]) => {
        assert.deepEqual(ids.map(id => id.toString()), [input.noteId]);
        return [];
      });
      const signs = approvals.mock.callCount();
      let prompts = 0;
      const options = { ...input, expectedAsset, confirmDisclosure: () => { prompts++; return true; } };
      await assert.rejects(session.preparePrivateNonFungibleClaim({ ...options, expectedAsset: changed }), /differs/);
      const mixed = supplied([original, VaultAsset.fungible(offeredToken.id(), 1n)]);
      await assert.rejects(session.preparePrivateNonFungibleClaim({ ...options, ...mixed }), /exactly one/);
      // The protocol can transport an opaque asset under a key whose class differs from the value.
      const opaque = VaultAsset.fromVaultEntry(original.vaultKey(), new Word(BigUint64Array.of(43n, 0n, 1n, 7n)));
      await assert.rejects(session.preparePrivateNonFungibleClaim({ ...options, ...supplied([opaque]), expectedAsset: terms(opaque) }),
        /one standard non-fungible asset/);
      const mixedOpaque = supplied([VaultAsset.fungible(offeredToken.id(), 1n), opaque]);
      const credits = [{ faucetId: offeredToken.id().toString(), amount: 1n }];
      await assert.rejects(session.preparePrivateFungibleClaim({ ...options, ...mixedOpaque, expectedAssets: credits }), /fungible assets/);
      const callback = piece('0x3817b63f2cbdd571387e905c7b1a86');
      await assert.rejects(session.preparePrivateNonFungibleClaim({ ...options, ...supplied([callback]), expectedAsset: terms(callback) }), /callback/);
      // A caller can pass a JS object with fields for two different methods.
      const ambiguous = { ...options, expectedAssets: [{ faucetId: offeredToken.id().toString(), amount: 1n }] };
      await assert.rejects(session.preparePrivateFungibleClaim(ambiguous), /fungible assets/);
      assert.equal(prompts, 0);
      await assert.rejects(session.preparePrivateNonFungibleClaim({ ...options, confirmDisclosure: details => {
        assert.deepEqual(details.asset, expectedAsset);
        assert.equal(details.recipientId, accountId);
        return false;
      } }), /permission/i);
      assert.equal(lookup.mock.callCount(), 0);
      await assert.rejects(session.preparePrivateNonFungibleClaim(options), (error: unknown) =>
        error instanceof PrivateClaimUnavailableError && error.reason === 'awaiting-inclusion' && error.noteId === input.noteId);
      assert.equal(lookup.mock.callCount(), 1);
      assert.equal(approvals.mock.callCount(), signs);
    });

    await t.test('recovering a fungible claim requires the original embedded Note even for one issuer', async t => {
      const row = drafts.get(otherDraft.id)!;
      const canonical = row.deltaPayload.metadata!;
      const legacy = { ...canonical, consumeNotesMetadataVersion: undefined, consumeNotesNotes: undefined };
      const bytes = Uint8Array.from(NoteFile.fromExpectedNote(new NoteDetails(otherNote.assets(), otherNote.recipient()),
        otherNote.metadata().tag(), otherProof.location().blockNum()).serialize());
      const fileInsteadOfNote = { ...canonical, consumeNotesNotes: [Buffer.from(bytes).toString('base64')] };
      const fromWire = (metadata: typeof canonical) => ({ ...row, deltaPayload: { ...row.deltaPayload, metadata } });
      let listed = legacy as typeof canonical, directed = listed;
      let rows: DeltaObject[] | undefined;
      t.mock.method(guardianApi, 'getDeltaProposals', async () => rows ?? [fromWire(listed)]);
      const get = t.mock.method(guardianApi, 'getDeltaProposal', async (_account: string, proposalId: string) => {
        assert.equal(proposalId, otherDraft.id);
        return fromWire(directed);
      });
      t.mock.method(guardianApi, 'getDeltaHistory', async () => ({ entries: [] }));
      t.mock.method(RpcClient.prototype, 'getNotesById', async (ids: NoteId[]) => {
        assert.deepEqual(ids.map(id => id.toString()), [secondId]);
        return [otherFetched];
      });
      t.mock.method(RpcClient.prototype, 'getNullifierCommitHeight', async () => undefined);
      async function openWallet() {
        const client = await openDevice(chain, accountFile);
        t.mock.method(MidenClient, 'create', async () => client);
        const wallet = await MidenPilotWallet.open({ ...network, tokenId: session.tokenId }, signer, () => {});
        t.after(() => wallet.close());
        return wallet;
      }
      const scalarWallet = await openWallet();
      const options = { noteId: secondId, noteBytes: bytes, reusePendingProposal: true, confirmDisclosure: () => true };
      const credit = { faucetId: offeredToken.id().toString(), amount: 1n };
      const scalar = await scalarWallet.preparePrivateClaim({ ...options, ...credit });
      assert.equal(scalar.id, otherDraft.id);
      scalarWallet.cancelReview(scalar.id);

      const wallet = await openWallet();
      const prepare = () => wallet.preparePrivateFungibleClaim({ ...options, expectedAssets: [credit] });
      listed = directed = canonical;
      const bundled = await prepare();
      assert.equal(bundled.id, scalar.id);
      assert.deepEqual(bundled.assets, [credit]);
      wallet.cancelReview(bundled.id);
      // The SDK now has the genuine v2 metadata cached. A later inconsistent response cannot borrow its approval.
      const hydrate = t.mock.method(Multisig.prototype, 'importProposal');
      for (const mismatch of [legacy, fileInsteadOfNote]) {
        listed = directed = mismatch;
        const before = get.mock.callCount();
        await assert.rejects(prepare());
        assert.equal(get.mock.callCount(), before, 'a mismatched listing must not fetch the proposal');
        listed = canonical;
        await assert.rejects(prepare());
        assert.ok(get.mock.callCount() > before, 'the directed response must be checked even after a valid cached import');
        assert.equal(hydrate.mock.callCount(), 0, 'unverified metadata must not reach Guardian note hydration');
      }
      // Another wallet can have proposed this same authenticated input at the same nonce with a different expiry.
      const alternative = await previous.createConsumeNotesProposal([secondId], { approvalExpirationDelta: 31 });
      assert.notEqual(alternative.id, otherDraft.id);
      const stored = drafts.get(alternative.id)!;
      drafts.delete(alternative.id);
      const older = { ...stored, deltaPayload: { ...stored.deltaPayload, metadata: {
        ...stored.deltaPayload.metadata!, consumeNotesMetadataVersion: undefined, consumeNotesNotes: undefined,
      } } };
      directed = canonical;
      rows = [older, fromWire(legacy)];
      const before = get.mock.callCount();
      await assert.rejects(prepare());
      assert.equal(get.mock.callCount(), before);
      assert.equal(hydrate.mock.callCount(), 0);

      const eligible = fromWire(canonical);
      for (const order of [[eligible, older], [older, eligible]]) {
        rows = order;
        const reads = get.mock.callCount(), imports = hydrate.mock.callCount();
        const recovered = await prepare();
        assert.equal(recovered.id, otherDraft.id);
        assert.deepEqual(new Set(get.mock.calls.slice(reads).map(call => call.arguments[1])), new Set([otherDraft.id]));
        assert.deepEqual(hydrate.mock.calls.slice(imports).map(call => JSON.parse(call.arguments[0]).commitment), [otherDraft.id]);
        wallet.cancelReview(recovered.id);
      }
      rows = [eligible, stored];
      const selectedReads = get.mock.callCount(), selectedImports = hydrate.mock.callCount();
      get.mock.mockImplementationOnce(async () => {
        throw new GuardianHttpError(404, 'Not found', JSON.stringify({
          code: 'proposal_not_found', message: 'Selected proposal unavailable', meta: { retryable: false },
        }));
      });
      await assert.rejects(prepare(), (error: unknown) => error instanceof GuardianHttpError && error.code === 'proposal_not_found');
      assert.deepEqual(get.mock.calls.slice(selectedReads).map(call => call.arguments[1]), [otherDraft.id]);
      assert.equal(hydrate.mock.callCount(), selectedImports);
      assert.equal(approvals.mock.callCount(), 0);
    });

    await t.test('a new order for the same offer keeps a distinct approval and its originating grant', async t => {
      const local = await openDevice(chain, accountFile);
      t.mock.method(MidenClient, 'create', async () => local);
      const wallet = await MidenPilotWallet.open({ ...network, tokenId: session.tokenId }, signer, () => {}, () => {});
      t.after(() => wallet.close());
      t.mock.method(RpcClient.prototype, 'getNotesById', async () => [rpcNote]);
      const before = listings.mock.callCount();
      const grant = new AbortController();
      const order = { noteId, noteBytes: full, confirmDisclosure: () => true, signal: grant.signal, reusePendingProposal: false };
      const preparing = wallet.prepareSwapFill(order);
      order.reusePendingProposal = true;
      const purchase = await preparing;
      assert.equal(listings.mock.callCount(), before);
      assert.notEqual(purchase.id, earlierOffer.id);
      assert.equal(purchase.operation.nonce, earlierOffer.nonce);
      assert.equal(purchase.noteId, noteId);
      assert.equal(purchase.paybackNoteId, expectedReturn.id().toString());
      grant.abort();
      await assert.rejects(wallet.authorize(purchase.id), { name: 'AbortError' });
      assert.equal(approvals.mock.callCount(), 0);
      wallet.cancelReview(purchase.id);
      // The unscoped wallet can still recover the older order for the same authenticated offer.
      const recovered = await wallet.prepareSwapFill({ noteId, noteBytes: full, confirmDisclosure: () => true });
      assert.equal(recovered.id, earlierOffer.id);
      assert.equal(listings.mock.callCount(), before + 1);
      wallet.cancelReview(recovered.id);
    });
    await t.test('a host can supply private payment preferences through getters and non-enumerable fields', async () => {
      const scope = new AbortController();
      class Payment {
        to = maker.id().toString();
        amount = 4n;
        faucetId = pay.faucetId;
        get visibility() { return 'private' as const; }
        get signal() { return scope.signal; }
        get reusePendingProposal() { return false; }
        confirmed = false;
        saved?: PrivateNoteFile;
        confirmDisclosure() { this.confirmed = true; return true; }
        async saveNoteFile(file: PrivateNoteFile) { this.saved = file; }
      }
      const payment = new Payment();
      const before = listings.mock.callCount();
      const preparing = session.prepareSend(payment);
      payment.amount = 11n;
      const review = await preparing;
      try {
        assert.equal(review.visibility, 'private');
        assert.equal(review.kind, 'send');
        assert.equal(review.amount, 4n);
        assert.equal(payment.confirmed, true);
        assert.equal(listings.mock.callCount(), before);
        await assert.rejects(session.authorize(review.id), /journal unavailable/i);
        assert.equal(payment.saved?.noteId, review.noteId);
        scope.abort();
        await assert.rejects(session.authorize(review.id), { name: 'AbortError' });
        assert.equal(approvals.mock.callCount(), 0);
      } finally { session.cancelReview(review.id); }

      const declined = new Payment();
      Object.defineProperty(declined, 'visibility', { value: 'private', enumerable: false });
      Object.defineProperty(declined, 'signal', { value: new AbortController().signal });
      declined.confirmDisclosure = () => false;
      await assert.rejects(session.prepareSend(declined), /permission/i);
    });
    await t.test('distinct purchases get fresh proposals while an ordinary send recovers the signed transfer', async t => {
      const payment = { to: maker.id().toString(), faucetId: pay.faucetId, amount: 7n };
      const existing = await previous.createP2idProposal(payment.to, payment.faucetId, payment.amount, {
        approvalExpirationDelta: 32, signOnCreate: true,
      });
      t.after(() => { drafts.delete(existing.id); });
      const before = listings.mock.callCount();
      const firstOptions = { ...payment, reusePendingProposal: false };
      const preparing = session.prepareSend(firstOptions);
      firstOptions.reusePendingProposal = true;
      const first = await preparing;
      session.cancelReview(first.id);
      const second = await session.prepareSend({ ...payment, reusePendingProposal: false });
      session.cancelReview(second.id);
      assert.equal(listings.mock.callCount(), before);
      assert.equal(new Set([existing.id, first.id, second.id]).size, 3);
      assert.equal(first.operation.nonce, second.operation.nonce);

      const recovered = await session.prepareSend(payment);
      assert.equal(recovered.id, existing.id);
      assert.equal(recovered.operation.nonce, first.operation.nonce);
      assert.equal(listings.mock.callCount(), before + 1);
      session.cancelReview(recovered.id);
    });
    const originalIds = [...drafts.keys()];
    // More previews than Guardian's default 20 pending proposals must be dismissible at one nonce.
    for (let amount = 1n; amount <= 21n; amount++) {
      const transfer = await session.prepareSend({ to: maker.id().toString(), faucetId: pay.faucetId, amount });
      session.cancelReview(transfer.id);
    }
    assert.deepEqual([...drafts.keys()], originalIds);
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

    await t.test('review cancellation, approval publication and recovery use the original private note', async t => {
      // The recipient's file and the journal must be saved before a wallet prompt or Guardian write.
      const files: { id: string; bytes: Uint8Array }[] = [];
      const privateSend = await session.prepareSend({ to: maker.id().toString(), amount: 4n, faucetId: pay.faucetId,
        visibility: 'private', confirmDisclosure: () => true,
        saveNoteFile: async file => { files.push({ id: file.noteId, bytes: file.bytes }); } });
      assert.equal(privateSend.kind, 'send');
      assert.equal(privateSend.visibility, 'private');
      assert.deepEqual(lookedUp, [noteId, noteId]);
      await assert.rejects(session.authorize(privateSend.id), /journal unavailable/i);
      assert.equal(approvals.mock.callCount(), 0);
      allowJournal = true;
      await assert.rejects(session.authorize(privateSend.id), /wallet declined/i);
      assert.deepEqual([...drafts.keys()], originalIds);
      assert.equal(put.mock.callCount(), 0);

      // A changed account while the wallet is open stops the signed create before its first POST.
      walletAllowed = true;
      pauseWhileSigning = true;
      await assert.rejects(session.authorize(privateSend.id), { code: 'account_busy' });
      assert.deepEqual([...drafts.keys()], originalIds);
      pauseWhileSigning = false;
      acceptsSubmissions = true;

      // The server stores the signed create but both its response and the first read are lost.
      loseWriteAndRead = true;
      const unknownPublication = (error: unknown) => error instanceof ApprovalPublicationError &&
        error.code === 'approval_publication_unknown' && error.proposalId === privateSend.id;
      await assert.rejects(session.authorize(privateSend.id), unknownPublication);
      await assert.rejects(session.prepareSend({ to: maker.id().toString(), amount: 4n, faucetId: pay.faucetId,
        signal: new AbortController().signal, reusePendingProposal: false, visibility: 'private',
        confirmDisclosure: () => assert.fail('A new order must preserve the signed approval'), saveNoteFile: async () => {} }), { code: 'account_busy' });
      const storedPayment = drafts.get(privateSend.id)!;
      const storedSummary = TransactionSummary.deserialize(Uint8Array.from(Buffer.from(storedPayment.deltaPayload.txSummary.data, 'base64')));
      assert.equal(storedSummary.toCommitment().toHex(), privateSend.id);
      assert.ok(storedSummary.outputNotes().notes().some(output => output.id().toString() === privateSend.noteId));
      assert.equal(storedPayment.deltaPayload.metadata?.amount, '4');
      assert.equal(storedPayment.deltaPayload.metadata?.recipientId, maker.id().toString());
      assert.equal(storedPayment.status.status, 'pending');
      assert.equal(storedPayment.status.cosignerSigs.length, 1);
      const stopAfterApproval = new Error('Operation ended after approval');
      const untilApproved = (id: string) => {
        const operation = new AbortController();
        return session.authorize(id, operation.signal, stage => {
          if (stage === 'proving') operation.abort(stopAfterApproval);
        });
      };
      const afterWrite = post.mock.callCount();
      losePreflight = true;
      await assert.rejects(session.resumeSignedApproval(privateSend.id), unknownPublication);
      loseRead = true;
      await assert.rejects(session.resumeSignedApproval(privateSend.id), unknownPublication);
      changedMetadata = { ...storedPayment.deltaPayload.metadata, requiredSignatures: 7 };
      await assert.rejects(untilApproved(privateSend.id), /stored proposal differs/i);
      changedMetadata = undefined;
      await assert.rejects(untilApproved(privateSend.id), error => error === stopAfterApproval);
      assert.equal(post.mock.callCount(), afterWrite);
      assert.equal(approvals.mock.calls[1].arguments[0], privateSend.id);
      assert.equal(approvals.mock.callCount(), 2); // one cancellation and one actual signature
      assert.equal(put.mock.callCount(), 0);
      assert.equal(drafts.size, originalIds.length + 1);
      assert.ok(files.length > 0);
      assert.ok(files.every(file => file.id === privateSend.noteId));
      assert.ok(files.every(file => Buffer.from(file.bytes).equals(Buffer.from(files[0].bytes))));
      session.cancelReview(privateSend.id);

      // A legacy pending proposal accepts a relayed approval. Even a 409 is reconciled by its exact ID.
      const legacyFill = await fill();
      assert.equal(legacyFill.id, earlierOffer.id);
      loseApprovalResponse = true;
      await assert.rejects(untilApproved(legacyFill.id), error => error === stopAfterApproval);
      assert.equal(put.mock.callCount(), 1);
      assert.equal(put.mock.calls[0].arguments[0].commitment, earlierOffer.id);
      assert.equal(approvals.mock.callCount(), 3);
      assert.equal(drafts.size, originalIds.length + 1);
      session.cancelReview(legacyFill.id);

      // Execute the published approval against the real MockChain using a local Guardian acknowledgement.
      const recoveredPayment = await session.prepareSend({ to: maker.id().toString(), amount: 4n, faucetId: pay.faucetId,
        visibility: 'private', confirmDisclosure: () => true, saveNoteFile: async () => {} });
      assert.equal(recoveredPayment.id, privateSend.id);
      const localGuardian = new EcdsaSigner(guardian);
      t.mock.method(guardianApi, 'pushDelta', async (delta: ExecutionDelta) => {
        const summary = TransactionSummary.deserialize(Uint8Array.from(Buffer.from(delta.deltaPayload.data, 'base64')));
        const id = summary.toCommitment().toHex();
        assert.equal(id, privateSend.id);
        return { accountId, nonce: delta.nonce, ackScheme: 'ecdsa', ackPubkey: localGuardian.publicKey,
          ackSig: await localGuardian.signCommitment(id) };
      });
      useLocalProver(t, device);
      await session.authorize(recoveredPayment.id);
      await advance(device);
      assert.equal(await device.accounts.getBalance(taker.id(), requestedToken.id()), 96n);
      const recipient = await openDevice(device, await chain.accounts.export(maker.id()));
      await recipient.notes.import(NoteFile.deserialize(files[0].bytes));
      await recipient.syncChain();
      const received = (await recipient.notes.get(privateSend.noteId))!;
      assert.ok(received.isAuthenticated());
      assert.equal(received.details().assets().fungibleAssets()[0].amount(), 4n);
      assert.equal(approvals.mock.callCount(), 3);
    });

    for (const [boundary, amount] of [
      ['absent on recovery', 8n], ['absent and still valid', 9n],
      ['concurrent unsigned proposal', 8n], ['expired during account preflight', 10n], ['revoked during recovery POST', 11n],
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
        if (boundary === 'expired during account preflight') {
          const createsBefore = post.mock.callCount();
          const stateTail = guardianApi.getStateTail;
          t.mock.method(guardianApi, 'getStateTail', async function (this: GuardianHttpClient, id: string) {
            const tail = await stateTail.call(this, id);
            if (approvals.mock.callCount() > signedBefore) await expireReview();
            return tail;
          });
          t.mock.method(RpcClient.prototype, 'getBlockHeaderByNumber', async (block?: number) => {
            if (block !== undefined) return header;
            const height = await freshDevice.getSyncHeight();
            return { blockNum: () => height };
          });
          const result = await wallet.authorize(review.id).catch(error => error);
          assert.equal(post.mock.callCount(), createsBefore);
          assert.match(result.message, /review expired/i);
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
            acceptsSubmissions = false;
            return existing;
          });
          try { await assert.rejects(wallet.authorize(review.id), { code: 'account_busy' }); }
          finally { acceptsSubmissions = true; }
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

      loseWriteAndRead = true;
      await assert.rejects(wallet.authorize(review.id), { code: 'approval_publication_unknown', proposalId: review.id });
      await assert.rejects(wallet.prepareSwapFill({ noteId, noteBytes: full, reusePendingProposal: false,
        confirmDisclosure: () => assert.fail('A new order must leave the retained signature available') }), { code: 'account_busy' });
      await assert.rejects(wallet.prepareSend({ ...payment, amount: 13n }), { code: 'account_busy' });
      listings.mock.mockImplementationOnce(async () => []);
      await assert.rejects(wallet.prepareSend(payment), { code: 'account_busy' });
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

    await t.test('a second EVM session can execute exactly the saved maker approval after the first loses the signed POST response', async t => {
      const ownerWallet = privateKeyToAccount(bytesToHex(owner.serialize().subarray(1)));
      const ack = new EcdsaSigner(guardian);
      let spendPrompts = 0, acknowledged = false, canonical = false;
      const wallet = fromTypedDataSigner({ address: ownerWallet.address, signTypedData: async data => {
        if (data.primaryType === 'MidenTransaction') spendPrompts++;
        return ownerWallet.signTypedData(data);
      } });
      const firstDevice = await openDevice(chain, accountFile);
      const secondDevice = await openDevice(chain, accountFile);
      const factory = t.mock.method(MidenClient, 'create', async () => firstDevice);
      const handles: OperationHandle[] = [];
      unavailableWorker(t);
      const open = (proving: 'local' | 'remote') => connectMiden({ wallet, proving, signal: new AbortController().signal, network: { ...network, tokenId: session.tokenId },
        onOperationUpdate: handle => { handles.push(handle); } });
      const first = await open('local');
      assert.equal(first.proving, 'local');
      t.after(() => first.close());
      const initialPosts = post.mock.callCount(), initialPuts = put.mock.callCount();
      let backup: SwapOfferFiles | undefined, canSave = false;
      const prepare = () => first.prepareSwapOffer({ offer: pay, request: receive, confirmDisclosure(details) {
        assert.deepEqual(details.prover, { mode: 'local' });
        return true;
      },
        saveOfferFiles: async files => {
          if (!canSave) { files.offerFile.fill(0); throw new Error('Backup unavailable'); }
          backup = files;
        } });
      const canceled = await prepare();
      first.cancelReview(canceled.id);
      const review = await prepare();
      assert.notEqual(review.noteId, canceled.noteId);
      await assert.rejects(first.authorize(review.id), /backup unavailable/i);
      assert.deepEqual([spendPrompts, post.mock.callCount(), handles.length], [0, initialPosts, 0]);
      canSave = true;
      loseWriteAndRead = true;
      await assert.rejects(first.authorize(review.id), { code: 'approval_publication_unknown', proposalId: review.id });
      assert.ok(backup);
      const creation = drafts.get(review.id)!;
      assert.equal(creation.deltaPayload.metadata?.proposalType, 'swap_offer');
      assert.deepEqual([handles[0], spendPrompts, post.mock.callCount()], [review.operation, 1, initialPosts + 1]);
      await first.close();
      factory.mock.mockImplementation(async () => secondDevice);
      const second = await open('remote');
      assert.equal(second.proving, 'remote');
      t.after(() => second.close());
      const resume = (accept = true) => second.restoreSwapOffer({ operation: handles[0], files: backup!, confirmDisclosure(details) {
        assert.deepEqual([details.offer, details.request], [pay, receive]);
        assert.deepEqual(details.prover, { url: network.proverUrl, receives: 'transaction-witness' });
        return accept;
      } });
      await assert.rejects(resume(false), /permission/i);
      assert.deepEqual([spendPrompts, post.mock.callCount(), handles.length], [1, initialPosts + 1, 1]);
      const previous = creation.status;
      assert.equal(previous.status, 'pending');
      t.mock.method(guardianApi, 'getDelta', async () => {
        if (canonical) return { ...creation, status: { status: 'canonical', timestamp: now } };
        if (acknowledged) return { ...creation, status: { status: 'candidate', timestamp: now } };
        throw new GuardianHttpError(404, 'Not found', JSON.stringify({ code: 'delta_not_found', message: 'No delta', meta: { retryable: false } }));
      });
      const push = t.mock.method(guardianApi, 'pushDelta', async (delta: ExecutionDelta) => {
        assert.equal(delta.deltaPayload.data, creation.deltaPayload.txSummary.data);
        acknowledged = true;
        return { accountId, nonce: delta.nonce, ackScheme: 'ecdsa', ackPubkey: ack.publicKey, ackSig: await ack.signCommitment(review.id) };
      });
      useLocalProver(t, secondDevice);
      await t.test('rejects inconsistent maker backups before disclosure or remote lookup', async t => {
        const files = backup!;
        const disclose = t.mock.fn(() => true);
        const sync = t.mock.method(secondDevice, 'syncChain');
        const lookup = t.mock.method(guardianApi, 'getDeltaProposal');
        const changeHint = (bytes: Uint8Array) => {
          const file = NoteFile.deserialize(bytes);
          return Uint8Array.from(NoteFile.fromExpectedNote(file.noteDetails()!, file.noteTag()!, handles[0].scanFrom + 1).serialize());
        };
        for (const change of [
          { offer: { ...files.offer, amount: files.offer.amount + 1n } },
          { request: { ...files.request, faucetId: second.tokenId } },
          { noteId: canceled.noteId },
          { returnFile: files.offerFile },
          { offerFile: changeHint(files.offerFile), returnFile: changeHint(files.returnFile) },
        ]) {
          await assert.rejects(second.restoreSwapOffer({ operation: handles[0], files: { ...files, ...change }, confirmDisclosure: disclose }));
        }
        assert.deepEqual([disclose.mock.callCount(), sync.mock.callCount(), lookup.mock.callCount()], [0, 0, 0]);
      });
      // Another recorded approval from this same wallet cannot authorize this offer.
      const entry = previous.cosignerSigs[0];
      assert.equal(entry.signature.scheme, 'ecdsa');
      const wrong = await ownerWallet.signTypedData({ domain: { name: 'Miden Transaction', version: '1' },
        types: { MidenTransaction: [{ name: 'txSummaryHash', type: 'bytes32' }] }, primaryType: 'MidenTransaction',
        message: { txSummaryHash: canceled.id as `0x${string}` } });
      creation.status = { ...previous, cosignerSigs: [{ ...entry, signature: { ...entry.signature, signature: wrong } }] };
      await assert.rejects(resume(), /does not verify/i);
      creation.status = { ...previous, cosignerSigs: [] };
      await assert.rejects(resume(), /does not hold/i);
      creation.status = previous;
      const restored = await resume();
      assert.deepEqual(restored, review);
      acknowledged = true;
      await assert.rejects(second.authorize(restored.id), /already recorded a delta/i);
      assert.equal(await second.verifySwapOfferCreation(restored.operation, restored.noteId), false);
      acknowledged = false;
      await t.test('canceling after the signed creation is read prevents a new Guardian candidate', async t => {
        const operation = new AbortController();
        let proving = false;
        const read = guardianApi.getDeltaProposal;
        t.mock.method(guardianApi, 'getDeltaProposal', async function (this: GuardianHttpClient, ...args: Parameters<typeof read>) {
          const result = await read.apply(this, args);
          if (proving) operation.abort();
          return result;
        });
        await assert.rejects(second.authorize(restored.id, operation.signal, stage => { proving = stage === 'proving'; }), { name: 'AbortError' });
        assert.deepEqual([push.mock.callCount(), spendPrompts], [0, 1]);
        assert.equal(handles.at(-1)?.txId, undefined);
      });
      await resume();
      await second.authorize(restored.id);
      assert.deepEqual([spendPrompts, post.mock.callCount(), put.mock.callCount(), push.mock.callCount()], [1, initialPosts + 1, initialPuts, 1]);
      const submitted = handles.at(-1)!;
      assert.equal(submitted.proposalId, review.id);
      assert.ok(submitted.txId);
      await advance(secondDevice);
      assert.equal(await secondDevice.accounts.getBalance(accountId, pay.faucetId), 100n - pay.amount);
      canonical = true;
      assert.equal(await second.verifySwapOfferCreation(restored.operation, canceled.noteId), false);
      assert.equal(await second.verifySwapOfferCreation(canceled.operation, restored.noteId), false);
      assert.equal(await second.verifySwapOfferCreation(restored.operation, restored.noteId), true);
    });

    for (const kind of ['fungible', 'non-fungible'] as const) {
      await t.test(`a second wallet funds the backed-up ${kind} note with the recorded approval`, async t => {
        let ledger = chain, opening = accountFile;
        let selected: NonFungibleAsset | undefined;
        if (kind === 'non-fungible') {
          ledger = await openDevice(chain, accountFile);
          const { note, asset } = await mintNonFungibleFixture(ledger, taker.id());
          await advance(ledger);
          await consume(ledger, note);
          selected = { issuerId: asset.faucetId().toString(), vaultKey: asset.vaultKey().toHex(), value: asset.intoWord().toHex() };
          opening = await ledger.accounts.export(taker.id());
          const funded = opening.account(), current = { ...state, commitment: funded.to_commitment().toHex(),
            stateJson: { data: Buffer.from(funded.serialize()).toString('base64') } };
          t.mock.method(guardianApi, 'getState', async () => current);
          t.mock.method(guardianApi, 'getStateTail', async () => ({ state: current, queue: [], acceptsSubmissions: true }));
          t.mock.method(guardianApi, 'getCanonicalNonce', async () => ({ nonce: Number(funded.nonce().asInt()), commitment: current.commitment }));
        }
        const firstDevice = await openDevice(ledger, opening), secondDevice = await openDevice(ledger, opening);
        const factory = t.mock.method(MidenClient, 'create', async () => firstDevice);
        const ethereum = privateKeyToAccount(bytesToHex(owner.serialize().subarray(1)));
        let spendingSignatures = 0;
        const wallet = fromTypedDataSigner({ address: ethereum.address, signTypedData: async data => {
          if (data.primaryType === 'MidenTransaction') spendingSignatures++;
          return ethereum.signTypedData(data);
        } });
        const handles: OperationHandle[] = [];
        const open = () => connectMiden({ wallet, signal: new AbortController().signal, network: { ...network, tokenId: session.tokenId },
          onOperationUpdate: handle => { handles.push(handle); } });
        const first = await open();
        t.after(() => first.close());
        const rows = [{ faucetId: pay.faucetId, amount: 3n }], to = maker.id().toString();
        const postsBefore = post.mock.callCount(), sync = t.mock.method(firstDevice, 'syncChain');
        const initialAsset = selected && { ...selected };
        type Backup = PrivateFungibleNoteFile | PrivateNonFungibleNoteFile;
        const prepare = (approve: boolean, saveNoteFile: (file: Backup) => Promise<void>) => {
          const common = { to, saveNoteFile };
          if (selected) return first.preparePrivateNonFungibleSend({ ...common, asset: selected, confirmDisclosure: details => {
            assert.equal(details.guardian.receives, 'full-private-note-and-signed-summary');
            assert.equal(details.recipientId, to);
            assert.deepEqual(details.asset, initialAsset);
            return approve;
          } });
          return first.preparePrivateFungibleSend({ ...common, assets: rows, confirmDisclosure: details => {
            assert.equal(details.guardian.receives, 'full-private-note-and-signed-summary');
            assert.equal(details.recipientId, to);
            assert.equal(details.assets[0].amount, 3n);
            return approve;
          } });
        };
        await assert.rejects(prepare(false, async () => assert.fail('A declined disclosure saved a note')), /permission/i);
        assert.equal(sync.mock.callCount(), 0);

        let saved: Backup | undefined, storageAvailable = false;
        const pending = prepare(true, async file => {
          if (!storageAvailable) { file.bytes.fill(0); throw Error('Backup unavailable'); }
          saved = file;
        });
        if (selected) Object.assign(selected, { value: new Word(BigUint64Array.of(1n, 2n, 3n, 4n)).toHex() });
        else rows[0].amount++;
        const review = await pending;
        if ('asset' in review) assert.deepEqual(review.asset, initialAsset);
        else assert.deepEqual(review.assets, [{ faucetId: pay.faucetId, amount: 3n }]);
        await assert.rejects(first.authorize(review.id), /backup unavailable/i);
        assert.deepEqual([spendingSignatures, handles.length, post.mock.callCount()], [0, 0, postsBefore]);
        storageAvailable = true;
        loseWriteAndRead = true;
        await assert.rejects(first.authorize(review.id), { code: 'approval_publication_unknown', proposalId: review.id });
        const backup = saved;
        assert.ok(backup);
        assert.deepEqual([handles[0], spendingSignatures, post.mock.callCount()], [review.operation, 1, postsBefore + 1]);
        await assert.rejects(first.prepareSend({ to, amount: 1n, faucetId: pay.faucetId }), { code: 'account_busy' });
        await first.close();

        factory.mock.mockImplementation(async () => secondDevice);
        const second = await open();
        t.after(() => second.close());
        const disclose = t.mock.fn(() => true);
        const restore = (operation: OperationHandle) => 'asset' in backup
          ? second.restoreSignedPrivateNonFungibleSend({ operation, file: backup, confirmDisclosure: disclose })
          : second.restoreSignedPrivateFungibleSend({ operation, file: backup, confirmDisclosure: disclose });
        await assert.rejects(restore({ ...handles[0], scanFrom: handles[0].scanFrom + 1 }));
        assert.equal(disclose.mock.callCount(), 0);
        t.mock.method(guardianApi, 'getDelta', async () => {
          throw new GuardianHttpError(404, 'Not found', JSON.stringify({ code: 'delta_not_found', message: 'No delta', meta: { retryable: false } }));
        });
        const ack = new EcdsaSigner(guardian);
        const recorded = drafts.get(review.id)!;
        const push = t.mock.method(guardianApi, 'pushDelta', async (delta: ExecutionDelta) => {
          assert.equal(delta.deltaPayload.data, recorded.deltaPayload.txSummary.data);
          return { accountId, nonce: delta.nonce, ackScheme: 'ecdsa', ackPubkey: ack.publicKey, ackSig: await ack.signCommitment(review.id) };
        });
        useLocalProver(t, secondDevice);
        const restored = await restore(handles[0]);
        assert.deepEqual(restored, review);
        await second.authorize(restored.id);
        await advance(secondDevice);
        assert.equal(await secondDevice.accounts.getBalance(accountId, pay.faucetId), initialAsset ? 100n : 97n);
        if (initialAsset) {
          const funded = (await secondDevice.accounts.get(accountId))!;
          assert.ok(funded.vault().assets().every(piece => piece.vaultKey().toHex() !== initialAsset.vaultKey));
        }
        assert.ok(handles.at(-1)?.txId);
        assert.deepEqual([spendingSignatures, post.mock.callCount(), push.mock.callCount()], [1, postsBefore + 1, 1]);
      });
    }

    await t.test('a checkpoint that awaits the same session fails promptly before signing', async t => {
      const payer = await openDevice(chain, accountFile);
      t.mock.method(MidenClient, 'create', async () => payer);
      const signer = new EcdsaSigner(owner);
      const signature = t.mock.method(signer, 'signCommitment');
      const lookup = t.mock.method(guardianApi, 'getDelta', async () => assert.fail('Reentrant read reached Guardian'));
      const config = { ...network, tokenId: session.tokenId };
      const wallet = await MidenPilotWallet.open(config, signer, () => {}, undefined, {
        async onOperationUpdate(handle) {
          await Promise.resolve();
          await wallet.getOperationStatus(handle);
        },
      });
      t.after(() => wallet.close());
      const review = await wallet.prepareSend({ to: maker.id().toString(), amount: 5n, faucetId: pay.faucetId, reusePendingProposal: false });
      const result = wallet.authorize(review.id);
      await assert.rejects(Promise.race([result, new Promise(resolve => setImmediate(resolve))]), { code: 'account_busy' });
      assert.equal(signature.mock.callCount(), 0);
      assert.equal(lookup.mock.callCount(), 0);
      wallet.cancelReview(review.id);
      t.mock.method(guardianApi, 'getDeltaHistory', async () => ({ entries: [] }));
      await wallet.getHistory();
    });

    await t.test('an abort listener closing a pending checkpoint shares the original shutdown', async t => {
      const payer = await openDevice(chain, accountFile);
      t.mock.method(MidenClient, 'create', async () => payer);
      const signer = new EcdsaSigner(owner);
      const signature = t.mock.method(signer, 'signCommitment');
      let entered!: () => void, nested: Promise<void> | undefined;
      const saving = new Promise<void>(resolve => { entered = resolve; });
      const onClose = t.mock.fn();
      const wallet = await MidenPilotWallet.open({ ...network, tokenId: session.tokenId }, signer, () => {}, undefined, {
        onClose,
        onOperationUpdate(_handle, signal) {
          signal.addEventListener('abort', () => { nested = wallet.close(); }, { once: true });
          entered();
          return new Promise<void>(() => {});
        },
      });
      t.after(() => wallet.close());
      const review = await wallet.prepareSend({ to: maker.id().toString(), amount: 5n, faucetId: pay.faucetId, reusePendingProposal: false });
      const canceled = assert.rejects(wallet.authorize(review.id), { name: 'AbortError' });
      await saving;
      const closing = wallet.close();
      await Promise.all([closing, nested, canceled]);
      assert.equal(nested, closing);
      assert.equal(onClose.mock.callCount(), 1);
      assert.equal(signature.mock.callCount(), 0);
    });

    await t.test('the first-payment guide recovers the exact receipt and public output after the recipient spends it', async t => {
      const payerDevice = await openDevice(chain, accountFile);
      const create = t.mock.method(MidenClient, 'create', async () => payerDevice);
      // Route the unmodified guide to the in-memory chain and its minted test token.
      const open = MidenPilotWallet.open;
      t.mock.method(MidenPilotWallet, 'open', (...args: Parameters<typeof open>) => {
        args[0] = network;
        return open(...args);
      });
      t.mock.method(payerDevice, 'feeFaucetId', async () => requestedToken.id());
      t.mock.method(globalThis, 'fetch', () => assert.fail('The example must stay on the test chain'));
      const tab = new Map<string, string>();
      const checkpoints: OperationHandle[] = [];
      const originalStore = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
      Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: {
        getItem: (key: string) => tab.get(key) ?? null,
        setItem(key: string, value: string) {
          tab.set(key, value);
          checkpoints.push(JSON.parse(value));
        },
      } });
      t.after(() => {
        if (originalStore) Object.defineProperty(globalThis, 'sessionStorage', originalStore);
        else Reflect.deleteProperty(globalThis, 'sessionStorage');
      });
      const signer = privateKeyToAccount(bytesToHex(owner.serialize().subarray(1)));
      let spendingSignatures = 0;
      const wallet = fromTypedDataSigner({ address: signer.address, signTypedData(data) {
        if (data.primaryType === 'MidenTransaction') {
          assert.equal(checkpoints.length, 1);
          spendingSignatures++;
        }
        return signer.signTypedData(data);
      } });
      const payments = await openPayments(wallet, new AbortController().signal);
      const first = payments.session;
      t.after(() => first.close());
      const recipient = (await payerDevice.accounts.create()).id();
      const sale = { recipientId: recipient.toString(), faucetId: pay.faucetId, amount: 5n };
      const review = await payments.prepare(sale.recipientId, '0.000005');
      assert.equal(review.amount, sale.amount);
      assert.equal(review.faucetId, sale.faucetId);
      await assert.rejects(payments.check(review.id), /No checkpoint/);
      const reference = (await payerDevice.transactions.captureAnchor(request)).blockHeader();
      const ack = new EcdsaSigner(guardian);
      t.mock.method(guardianApi, 'pushDelta', async (delta: ExecutionDelta) => ({ accountId, nonce: delta.nonce,
        ackScheme: 'ecdsa', ackPubkey: ack.publicKey, ackSig: await ack.signCommitment(review.id) }));
      useLocalProver(t, payerDevice);
      // A rendering error after apply must never make the caller think the payment failed.
      const stages: string[] = [];
      const renderingError = new Error('Progress view unmounted');
      const reports: unknown[] = [];
      const previousReporter = Object.getOwnPropertyDescriptor(globalThis, 'reportError');
      Object.defineProperty(globalThis, 'reportError', { configurable: true, value: (error: unknown) => reports.push(error) });
      t.after(() => {
        if (previousReporter) Object.defineProperty(globalThis, 'reportError', previousReporter);
        else Reflect.deleteProperty(globalThis, 'reportError');
      });
      await first.authorize(review.id, undefined, stage => {
        stages.push(stage);
        if (stage === 'confirming') throw renderingError;
      });
      assert.deepEqual(stages, ['signing', 'proving', 'submitting', 'confirming']);
      assert.deepEqual(reports, [renderingError]);
      await advance(payerDevice);
      assert.equal(tab.size, 1);
      assert.equal(checkpoints.length, 2);
      const [minimal, operation] = checkpoints;
      assert.equal(minimal.txId, undefined);
      assert.equal(operation.proposalId, review.id);
      const txId = operation.txId!;
      const tx = (await payerDevice.transactions.list()).find(item => item.id().toHex() === txId)!;
      const [received] = await payerDevice.notes.listAvailable({ account: recipient });
      const note = received.toNote();
      const noteId = note.id().toString();
      const block = tx.transactionStatus().getBlockNum()!;
      assert.equal(received.inclusionProof()!.location().blockNum(), block);
      assert.equal(note.metadata().noteType(), NoteType.Public);
      await payerDevice.transactions.consume({ account: recipient, notes: [noteId] });
      await advance(payerDevice);
      assert.equal((await payerDevice.notes.get(noteId))?.isConsumed(), true);
      const tip = (await payerDevice.transactions.captureAnchor(request)).blockHeader();
      await first.close();

      const readerDevice = await openDevice(chain, accountFile);
      create.mock.mockImplementation(async () => readerDevice);
      t.mock.method(readerDevice, 'feeFaucetId', async () => requestedToken.id());
      const reopened = await openPayments(wallet, new AbortController().signal, first.id);
      const reader = reopened.session;
      assert.equal(reader.id, first.id);
      t.after(() => reader.close());
      const canonical = { ...drafts.get(review.id)!, newCommitment: tx.finalAccountState().toHex(), status: { status: 'canonical' as const, timestamp: now } };
      const deltas = t.mock.method(guardianApi, 'getDelta', async (id: string, nonce: number) => {
        assert.deepEqual([id, nonce], [operation.accountId, operation.nonce]);
        return canonical;
      });
      const rpc = RpcClient.prototype;
      t.mock.method(rpc, 'getBlockHeaderByNumber', async (height?: number) => height === reference.blockNum() ? reference : tip);
      const scans = t.mock.method(rpc, 'syncTransactions', async (from: number, to: number, accounts: Array<typeof recipient>) => {
        assert.deepEqual(accounts.map(value => value.toString()), [accountId]);
        assert.ok(from <= block && block <= to && to <= operation.txExpiresAt!);
        return [{ id: () => tx.id(), accountId: () => tx.accountId(), blockNum: () => block }];
      });
      t.mock.method(rpc, 'getNotesById', () => assert.fail('A public payment output needs no note-ID lookup'));
      t.mock.method(rpc, 'getNullifierCommitHeight', () => assert.fail('Reading the output must not track its recipient'));
      const original = { operation, txId, ...sale };
      const get = (change: Partial<typeof original> = {}) => reader.getPublicPaymentOutput({ ...original, ...change });
      assert.equal(await get({ operation: minimal }), null);
      assert.equal(await get({ txId: noteId }), null);
      assert.equal(deltas.mock.callCount(), 0);
      for (const change of [{ recipientId: accountId }, { faucetId: offeredToken.id().toString() }, { amount: sale.amount + 1n },
        { operation: { ...operation, proposalId: noteId } }]) assert.equal(await get(change), null);
      assert.equal(scans.mock.callCount(), 0);
      scans.mock.mockImplementationOnce(async () => []);
      assert.equal(await get(), null);
      const aborted = new AbortController();
      deltas.mock.mockImplementationOnce(async () => { aborted.abort(); return canonical; });
      await assert.rejects(reader.getPublicPaymentOutput({ ...original, signal: aborted.signal }), { name: 'AbortError' });
      const result = await get();
      assert.ok(result);
      assert.deepEqual([result.txId, result.block, result.noteId], [txId, block, noteId]);
      assert.deepEqual(result.bytes, Uint8Array.from(note.serialize()));
      assert.equal(Note.deserialize(result.bytes).id().toString(), noteId);

      // A fresh session can resolve a JSON checkpoint even after the recipient spends the note.
      await assert.rejects(reopened.check(noteId), /No checkpoint/);
      assert.deepEqual(await reopened.check(review.id), { status: 'included', receipt: { proposalId: review.id, txId, block } });
      assert.equal(spendingSignatures, 1);

      // Protocol 0.19 serializes a Partial as metadata, recipient digest, assets and attachments.
      // Its public JS bindings can parse a Partial but do not expose a constructor. Change only this output's representation.
      const rawSummary = Buffer.from(canonical.deltaPayload.txSummary.data, 'base64');
      const rawNote = Buffer.from(note.serialize());
      const at = rawSummary.indexOf(rawNote);
      const metadataEnd = 1 + 1 + 15 + 4; // version, note type, sender ID, tag
      const assetsEnd = rawNote.indexOf(note.script().serialize(), metadataEnd);
      assert.ok(at > 0 && assetsEnd > metadataEnd);
      assert.equal(rawSummary[at - 1], 0); // Full
      assert.equal(rawNote.at(-1), 0); // no attachments
      function alternateSummary(output: Buffer) {
        const bytes = Buffer.concat([rawSummary.subarray(0, at - 1), output, rawSummary.subarray(at + rawNote.length)]);
        return TransactionSummary.deserialize(bytes);
      }
      function serve(summary: TransactionSummary) {
        deltas.mock.mockImplementationOnce(async () => ({ ...canonical, deltaPayload: { ...canonical.deltaPayload,
          txSummary: { data: Buffer.from(summary.serialize()).toString('base64') } } }));
      }
      const reduced = alternateSummary(Buffer.concat([Buffer.of(1), rawNote.subarray(0, metadataEnd),
        note.recipient().digest().serialize(), rawNote.subarray(metadataEnd, assetsEnd), Buffer.of(0)]));
      assert.equal(reduced.toCommitment().toHex(), operation.proposalId);
      assert.equal(reduced.outputNotes().notes().find(output => output.id().toString() === noteId)!.intoFull(), undefined);
      serve(reduced);
      assert.deepEqual(await get(), result);

      // Bind the handle to each changed summary too. A more permissive reader would reach the RPC for these unrelated outputs.
      const priorScans = scans.mock.callCount();
      async function rejectChange(changed: TransactionSummary) {
        const changedId = transactionIdFromDelta(operation.nonce, canonical.prevCommitment, canonical.newCommitment, changed);
        const changedOperation = { ...operation, txId: changedId, proposalId: changed.toCommitment().toHex() };
        serve(changed);
        assert.equal(await get({ operation: changedOperation, txId: changedId }), null);
      }
      const attached = Note.withAttachments(note.assets(), note.metadata(), note.recipient(), [new NoteAttachment()]);
      for (const other of [
        attached,
        new Note(note.assets(), new NoteMetadata(taker.id(), NoteType.Private, note.metadata().tag()), note.recipient()),
        new Note(note.assets(), new NoteMetadata(recipient, NoteType.Public, note.metadata().tag()), note.recipient()),
        new Note(note.assets(), note.metadata(), new NoteRecipient(note.recipient().serialNum(), NoteScript.p2id(),
          new NoteStorage(new FeltArray([recipient.suffix(), recipient.prefix(), new Felt(0n), new Felt(1n)])))),
      ]) await rejectChange(alternateSummary(Buffer.concat([Buffer.of(0), other.serialize()])));

      // MockChain charges zero here. Add a second real output alongside the valid payment in its u16-length output list.
      const countOffset = at - 1 - 2;
      assert.equal(rawSummary.readUInt16LE(countOffset), 1);
      const extra = Buffer.concat([rawSummary.subarray(0, countOffset), Buffer.of(2, 0), rawSummary.subarray(countOffset + 2, at + rawNote.length),
        Buffer.of(0), attached.serialize(), rawSummary.subarray(at + rawNote.length)]);
      await rejectChange(TransactionSummary.deserialize(extra));
      assert.equal(scans.mock.callCount(), priorScans);
      assert.equal(spendingSignatures, 1);
      assert.equal(await readerDevice.notes.get(noteId), null);
    });

    await t.test('a fresh payer session proves delivery of exactly its funded P2ID backup', async t => {
      t.mock.method(guardianApi, 'getDeltaHistory', async () => ({ entries: [] }));
      const local = await openDevice(chain, accountFile);
      const create = t.mock.method(MidenClient, 'create', async () => local);
      const payer = new EcdsaSigner(owner);
      const sign = t.mock.method(payer, 'signCommitment');
      const checkpoints: OperationHandle[] = [];
      const config = { ...network, tokenId: session.tokenId };
      const first = await MidenPilotWallet.open(config, payer, () => {}, undefined,
        { onOperationUpdate: handle => { checkpoints.push(handle); } });
      t.after(() => first.close());
      let file!: PrivateNoteFile;
      const options = { to: maker.id().toString(), faucetId: pay.faucetId, amount: 6n, visibility: 'private' as const,
        reusePendingProposal: false, confirmDisclosure: () => true, saveNoteFile: async (saved: PrivateNoteFile) => { file = structuredClone(saved); } };
      const gate = new AbortController();
      const preflight = t.mock.method(guardianApi, 'getCanonicalNonce', async () => {
        gate.abort();
        return { nonce: Number(taker.nonce().asInt()), commitment };
      });
      await assert.rejects(first.prepareSend({ ...options, signal: gate.signal }), { name: 'AbortError' });
      await first.getHistory();
      preflight.mock.restore();
      assert.equal(sign.mock.callCount(), 0);

      const review = await first.prepareSend({ ...options, signal: new AbortController().signal });
      const ack = new EcdsaSigner(guardian);
      t.mock.method(guardianApi, 'pushDelta', async (delta: ExecutionDelta) => ({ accountId, nonce: delta.nonce,
        ackScheme: 'ecdsa', ackPubkey: ack.publicKey, ackSig: await ack.signCommitment(review.id) }));
      useLocalProver(t, local);
      const reference = (await local.transactions.captureAnchor(request)).blockHeader();
      await first.authorize(review.id);
      await local.notes.import(NoteFile.deserialize(file.bytes));
      await advance(local);
      const [minimal, enriched] = checkpoints;
      assert.equal(reference.blockNum(), minimal.scanFrom);
      assert.equal(minimal.txId, undefined);
      const tx = (await local.transactions.list()).find(item => item.id().toHex() === enriched.txId)!;
      const output = (await local.notes.get(file.noteId))!;
      assert.ok(output?.inclusionProof(), 'The real MockChain output must be included');
      const details = NoteFile.deserialize(file.bytes).noteDetails()!;
      const metadata = new NoteMetadata(taker.id(), NoteType.Private, NoteTag.withAccountTarget(maker.id()));
      const created = new Note(details.assets(), metadata, details.recipient());
      const full = { ...file, bytes: Uint8Array.from(NoteFile.fromInputNote(InputNote.authenticated(created, output.inclusionProof()!)).serialize()) };
      const includedBlock = tx.transactionStatus().getBlockNum()!;
      assert.equal(output.inclusionProof()!.location().blockNum(), includedBlock);
      const blockHeader = (await local.transactions.captureAnchor(request)).blockHeader();
      assert.equal(blockHeader.blockNum(), includedBlock);
      const canonical = { ...drafts.get(review.id)!, newCommitment: tx.finalAccountState().toHex(), status: { status: 'canonical' as const, timestamp: now } };
      const activeRead = t.mock.method(guardianApi, 'getDelta', async () => canonical);
      const rpc = RpcClient.prototype;
      t.mock.method(rpc, 'getNotesById', () => assert.fail('A delivery receipt does not disclose the note ID to the RPC'));
      t.mock.method(rpc, 'getNullifierCommitHeight', () => assert.fail('The payer does not look up the recipient’s spend'));
      const headers = t.mock.method(rpc, 'getBlockHeaderByNumber', async (block?: number) => {
        if (block === minimal.scanFrom) return reference;
        assert.ok(block === undefined || block === includedBlock);
        return blockHeader;
      });
      const scans = t.mock.method(rpc, 'syncTransactions', async (from: number, to: number, accounts: Array<ReturnType<typeof taker.id>>) => {
        assert.ok(from >= minimal.scanFrom && from <= to && to <= includedBlock);
        assert.deepEqual(accounts.map(a => a.toString()), [accountId]);
        return to < includedBlock ? [] : [{ id: () => tx.id(), accountId: () => tx.accountId(), blockNum: () => includedBlock }];
      });
      const expected = { txId: enriched.txId, block: includedBlock, noteId: file.noteId };
      const decline = { ...options, signal: new AbortController().signal, confirmDisclosure: () => false };
      await assert.rejects(first.prepareSend(decline), { code: 'account_busy' });
      assert.deepEqual(await first.getPrivateSendReceipt({ operation: minimal, file }), expected);
      await assert.rejects(first.prepareSend(decline), /permission/i);
      const priorReads = activeRead.mock.callCount(), priorScans = scans.mock.callCount();
      await first.close();
      const next = await openDevice(chain, accountFile);
      create.mock.mockImplementation(async () => next);
      const second: MidenSession = await MidenPilotWallet.open(config, payer, () => {});
      t.after(() => second.close());
      // A caller-bound recovery rebuilds the exact saved output locally. The fresh RPC rejects note-ID lookups.
      const reopened = await second.prepareSend({ ...options, reusePendingProposal: true, signal: new AbortController().signal });
      assert.equal(reopened.id, review.id);
      second.cancelReview(reopened.id);
      const lookup = (backup = file, operation = minimal) => second.getPrivateSendReceipt({ file: backup, operation });
      for (const altered of [
        { ...file, proposalId: noteId }, { ...file, recipientId: accountId }, { ...file, senderId: maker.id().toString() },
        { ...file, faucetId: offeredToken.id().toString() }, { ...file, amount: file.amount + 1n },
        { ...file, bytes: Uint8Array.from([...file.bytes, 0]) }, { ...file, bytes: new Uint8Array(65_537) },
      ]) await assert.rejects(lookup(altered));
      assert.equal(activeRead.mock.callCount(), priorReads);
      activeRead.mock.mockImplementationOnce(async () => ({ ...canonical, newCommitment: undefined }));
      assert.equal(await lookup(), null);
      activeRead.mock.mockImplementationOnce(async () => ({ ...canonical, status: { status: 'candidate' as const, timestamp: now } }));
      assert.equal(await lookup(), null);
      activeRead.mock.mockImplementationOnce(async () => { throw new Error('Delta temporarily unavailable'); });
      await assert.rejects(lookup(), /temporarily unavailable/);

      const other = new Note(details.assets(), metadata, new NoteRecipient(Word.fromHex(noteId), details.recipient().script(), details.recipient().storage()));
      const otherFile = NoteFile.fromExpectedNote(new NoteDetails(other.assets(), other.recipient()), metadata.tag(), minimal.scanFrom);
      assert.equal(await lookup({ ...file, noteId: other.id().toString(), bytes: Uint8Array.from(otherFile.serialize()) }), null);
      assert.equal(await lookup(file, { ...enriched, txId: noteId }), null);
      assert.notEqual(reference.commitment().toHex(), blockHeader.commitment().toHex());
      t.mock.method(blockHeader, 'blockNum', () => minimal.scanFrom, { times: 1 });
      headers.mock.mockImplementationOnce(async () => blockHeader);
      assert.equal(await lookup(), null);
      assert.equal(scans.mock.callCount(), priorScans);
      scans.mock.mockImplementationOnce(async () => [{ id: () => tx.id(), accountId: () => tx.accountId(), blockNum: () => includedBlock + 1 }]);
      assert.equal(await lookup(), null);
      scans.mock.mockImplementationOnce(async () => []);
      assert.equal(await lookup(), null);
      for (const proof of [otherProof, NoteInclusionProof.mockAtBlock(includedBlock)]) {
        const wrongProof = NoteFile.fromInputNote(InputNote.authenticated(created, proof));
        assert.equal(await lookup({ ...file, bytes: Uint8Array.from(wrongProof.serialize()) }), null);
      }
      const mutable = { ...file, bytes: file.bytes.slice() };
      const waiting = lookup(mutable);
      mutable.bytes.fill(0);
      assert.deepEqual(await waiting, expected);
      assert.deepEqual(await lookup(full, enriched), expected);
      assert.deepEqual(scans.mock.calls.at(-1)!.arguments.slice(0, 2), [includedBlock, includedBlock]);

      const searches = scans.mock.callCount(), canceled = new AbortController();
      activeRead.mock.mockImplementationOnce(async () => {
        canceled.abort();
        return canonical;
      });
      await assert.rejects(second.getPrivateSendReceipt({ file, operation: minimal, signal: canceled.signal }), { name: 'AbortError' });
      await second.getHistory();
      assert.equal(scans.mock.callCount(), searches);
      assert.equal(sign.mock.callCount(), 1);
      assert.equal(await next.notes.get(file.noteId), null);

      await t.test('a historical receipt includes its last eligible block and pages an open-ended approval through cancellation', async t => {
        const from = minimal.scanFrom, farTip = from + 100_000;
        t.mock.method(blockHeader, 'blockNum', () => farTip);
        const row = (id: string, block: number) => ({ id: () => TransactionId.fromHex(id), accountId: () => taker.id(), blockNum: () => block });
        const end = minimal.approvalExpiresAt!;
        scans.mock.mockImplementationOnce(async (start, stop) => {
          assert.deepEqual([start, stop], [from, end]);
          return [row(enriched.txId!, end)];
        });
        // Even a minimal saved handle that omitted the expiry is bounded by the signed summary.
        assert.deepEqual(await lookup(file, { ...minimal, approvalExpiresAt: undefined }), { ...expected, block: end });

        const { request } = await buildP2idTransactionRequest(next, accountId, maker.id().toString(), file.faucetId, file.amount,
          { noteType: NoteType.Private, boundBlockNum: from });
        const summary = await executeForSummaryAtTip(next, accountId, request);
        const [note] = request.expectedOutputOwnNotes();
        const noteId = note.id().toString();
        const legacy = { ...minimal, proposalId: summary.toCommitment().toHex(), approvalExpiresAt: undefined };
        const backup = { ...file, proposalId: legacy.proposalId, noteId, bytes: Uint8Array.from(
          NoteFile.fromExpectedNote(new NoteDetails(note.assets(), note.recipient()), note.metadata().tag(), from).serialize()) };
        const original = { ...canonical, deltaPayload: { ...canonical.deltaPayload,
          txSummary: { data: Buffer.from(summary.serialize()).toString('base64') } } };
        activeRead.mock.mockImplementation(async () => original);
        const legacyTx = transactionIdFromDelta(legacy.nonce, original.prevCommitment, original.newCommitment, summary);
        const stop = new AbortController();
        const windows: number[][] = [];
        const foundAt = from + 256;
        scans.mock.mockImplementation(async (start, end) => {
          windows.push([start, end]);
          if (windows.length === 2) stop.abort();
          return start <= foundAt && foundAt <= end ? [row(legacyTx, foundAt)] : [];
        });
        await assert.rejects(second.getPrivateSendReceipt({ operation: legacy, file: backup, signal: stop.signal }), { name: 'AbortError' });
        await second.getHistory();
        assert.deepEqual(windows, [[from, from + 127], [from + 128, from + 255]]);
        const retried = await second.getPrivateSendReceipt({ operation: legacy, file: backup });
        assert.deepEqual(retried, { txId: legacyTx, block: foundAt, noteId });
        assert.deepEqual(windows.slice(2), [[from, from + 127], [from + 128, from + 255], [from + 256, from + 383]]);
        assert.equal(sign.mock.callCount(), 1);
      });
    });

    // Independent devices start at the same funded MockChain state. Only the submission transport and
    // Guardian's HTTP responses are controlled; each device signs, executes and proves its actual fill.
    const unrelatedDraft = drafts.get(otherDraft.id)!;
    for (const mode of [
      'resend', 'lost response', 'included during scan', 'filled by another account', 'other executor', 'replaced', 'second failure',
      'apply failure', 'cancel after acceptance', 'expired', 'expires during scan', 'session ended', 'logout during retry save', 'checkpoint failure', 'missing transaction reservation', 'rejected',
      'expires checking checkout', 'expires checking checkout resend', 'reservation lost during height read', 'local prover unavailable',
    ] as const) {
      await t.test(`explicit proof submission recovery: ${mode}`, async t => {
        drafts.clear();
        drafts.set(otherDraft.id, unrelatedDraft);
        const priorCreates = post.mock.callCount(), priorApprovals = put.mock.callCount();
        const local = await openDevice(chain, accountFile);
        const localOnly = mode === 'local prover unavailable';
        if (localOnly) unavailableWorker(t);
        const signingWallet = new EcdsaSigner(owner), ack = new EcdsaSigner(guardian);
        const signatures = t.mock.method(signingWallet, 'signCommitment');
        const walletAuth = t.mock.method(signingWallet, 'signAccountIdWithTimestamp');
        let guarded!: Signer, requestAuth = false;
        t.mock.method(MultisigClient.prototype, 'startSession', async (signer: Signer) => { guarded = signer; });
        const checkpoints: OperationHandle[] = [];
        const lifetime = new AbortController(), caller = new AbortController();
        t.mock.method(MidenClient, 'create', async () => local);
        let status: 'candidate' | 'retained' | 'canonical' = 'candidate', chainUnavailable = false;
        let reported: DeltaObject;
        let base = commitment;
        t.mock.method(guardianApi, 'getCanonicalNonce', async () => {
          if (requestAuth) await guarded.signAccountIdWithTimestamp(accountId, Date.now());
          return { nonce: Number(account.nonce().asInt()), commitment: base };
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
        t.mock.method(RpcClient.prototype, 'getNullifierCommitHeight', async (id: Word, from: number) => {
          assert.equal(id.toHex(), note.nullifier().toHex());
          assert.ok(from <= head);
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
        let proofs = 0, remoteProofs = 0, submissions = 0, applies = 0;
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
            const proven = await prove(); // MockChain's prover, with no remote connection.
            const submit = proven.submit.bind(proven);
            const id = proven.proof.id().toHex();
            assert.equal(proven.result.id().toHex(), id);
            t.mock.method(proven, 'submit', async () => {
              submissions++;
              if (mode === 'rejected') throw new Error('Invalid transaction proof');
              const unknown = new Error(`failed to submit proven transaction: submission of transaction ${id} came back without a definite outcome, so the node may or may not have accepted it`);
              if (mode === 'second failure' || (submissions === 1 && mode !== 'lost response' && mode !== 'included during scan' && mode !== 'apply failure' && mode !== 'cancel after acceptance')) throw unknown;
              const accepted = await submit();
              deliveredId = id;
              if (mode === 'cancel after acceptance') caller.abort();
              if (mode === 'included during scan') throw unknown;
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
          await assert.rejects(session.authorize(review.id), /local proving failed/i);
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
          await assert.rejects(session.retryProof(), /local proving failed/i);
          assert.deepEqual(checkpoints, [review.operation]);
          assert.equal(post.mock.callCount(), priorCreates + 1);
          assert.equal(signatures.mock.callCount(), 1);
          assert.equal(remoteProofs, 0);
          lifetime.abort();
          assert.equal(session.signal.aborted, true);
          return;
        }
        let releaseSave!: () => void, saving: AbortSignal | undefined;
        const verify = (handle: OperationHandle, active: AbortSignal) => {
          if (!handle.txId || handle.txExpiresAt === undefined) return;
          if (mode === 'logout during retry save' && submissions > 0) {
            saving = active;
            const save = new Promise<void>(resolve => { releaseSave = resolve; });
            lifetime.abort();
            return save;
          }
          if (!reservationAvailable || mode === 'missing transaction reservation') throw new Error('Order lost its transaction');
          if (mode === 'expires checking checkout' || (mode === 'expires checking checkout resend' && submissions > 0)) head = handle.txExpiresAt;
          if (mode === 'reservation lost during height read') dropOnNextTip = true;
        };
        const stoppedAtCheckpoint = mode === 'checkpoint failure' || mode === 'missing transaction reservation' ||
          mode === 'expires checking checkout' || mode === 'reservation lost during height read';
        const reason = mode === 'apply failure' ? /local store failed/i : mode === 'checkpoint failure' ? /could not save/i :
          mode === 'missing transaction reservation' || mode === 'reservation lost during height read' ? /order lost its transaction/i :
          mode === 'expires checking checkout' ? /expired before submission/i :
          mode === 'rejected' ? /invalid transaction proof/i : /without a definite outcome/i;
        const authorization = session.authorize(review.id, caller.signal, undefined, verify);
        if (mode === 'cancel after acceptance') {
          await authorization;
          assert.ok(caller.signal.aborted);
        } else await assert.rejects(authorization, reason);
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
        } else if (mode === 'included during scan' || mode === 'expires during scan') {
          const before = head;
          ranges.length = 0;
          afterRange = async () => {
            if (head === before) {
              await mineBlock();
              if (mode === 'included during scan') {
                assert.equal(deliveredId, txId);
                landed = { id: deliveredId, block: head };
              }
            } else if (mode === 'expires during scan') head = txExpiresAt;
          };
          await assert.rejects(session.retrySubmission(txId), mode === 'included during scan' ? /already been confirmed/i : /expired/i);
          afterRange = undefined;
          assert.deepEqual(ranges, [[review.operation.scanFrom, before], [before + 1, before + 1]]);
          if (mode === 'included during scan') {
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
        } else if (mode === 'lost response') {
          // The consumed note is visible locally before the transaction index returns its block.
          indexed = false;
          await assert.rejects(session.retrySubmission(txId));
          indexed = true;
          await assert.rejects(session.retrySubmission(txId));
          assert.deepEqual((await session.refresh()).receipt, { proposalId: review.id, txId, block: landed!.block });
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
        } else if (mode === 'session ended' || mode === 'second failure') {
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
        } else if (mode === 'expired') {
          head = txExpiresAt;
        } else if (mode === 'expires checking checkout resend') {
          assert.deepEqual((await session.refresh()).retrySubmission, { txId, txExpiresAt });
          await assert.rejects(session.retrySubmission(txId), /expired/i);
        }
        await assert.rejects(session.retrySubmission(txId));
        if (!session.signal.aborted) assert.equal((await session.refresh()).retrySubmission, undefined);
        assert.equal(walletAuth.mock.callCount(), 0);
        assert.deepEqual([signatures.mock.callCount(), proofs, submissions, applies, checkpoints.length],
          [1, 1, stoppedAtCheckpoint ? 0 : mode === 'resend' || mode === 'second failure' ? 2 : 1,
            mode === 'resend' || mode === 'apply failure' || mode === 'cancel after acceptance' ? 1 : 0, 2]);
      });
    }
    await t.test('successive private P2ID claims each need consent and an exact receipt releases the first attempt', async t => {
      const local = await openDevice(chain, accountFile);
      t.mock.method(MidenClient, 'create', async () => local);
      const payoutSigner = new EcdsaSigner(owner);
      const sign = t.mock.method(payoutSigner, 'signCommitment');
      const saved: OperationHandle[] = [];
      let signedProposal: string | undefined;
      const hostNetwork = { ...network, tokenId: session.tokenId };
      const wallet = await MidenPilotWallet.open(hostNetwork, payoutSigner, () => {}, undefined,
        { onOperationUpdate: handle => {
          if (handle.proposalId === signedProposal && !handle.txId) throw new Error('The saved pre-approval checkpoint is no longer writable.');
          saved.push(handle);
        } });
      t.after(() => wallet.close());
      t.mock.method(guardianApi, 'getDeltaHistory', async () => ({ entries: [] }));
      const rpc = RpcClient.prototype;
      let included = true, spent: number | undefined, badProof = false;
      const lookup = t.mock.method(rpc, 'getNotesById', async (ids: NoteId[]) => {
        assert.deepEqual(ids.map(id => id.toString()), [secondId]);
        return included ? [new FetchedNote(otherNote.id(), otherNote.metadata(), badProof ? proof : otherProof)] : [];
      });
      const block = otherProof.location().blockNum();
      const checkSpent = t.mock.method(rpc, 'getNullifierCommitHeight', async (id: Word, from: number) => {
        assert.equal(id.toHex(), otherNote.nullifier().toHex());
        assert.equal(from, block);
        return spent;
      });
      const noteBytes = Uint8Array.from(NoteFile.fromExpectedNote(new NoteDetails(otherNote.assets(), otherNote.recipient()),
        otherNote.metadata().tag(), block).serialize());
      const payout = { noteId: secondId, noteBytes, faucetId: offeredToken.id().toString(), amount: 1n, reusePendingProposal: false,
        confirmDisclosure: () => true };
      const rawPayout = { ...payout, noteBytes: Uint8Array.from(otherNote.serialize()) };
      const unavailable = (reason: PrivateClaimUnavailableError['reason']) =>
        (error: unknown) => error instanceof PrivateClaimUnavailableError && error.noteId === secondId && error.reason === reason;
      await assert.rejects(wallet.preparePrivateClaim({ ...payout, amount: 2n }));
      await assert.rejects(wallet.preparePrivateClaim({ ...payout, confirmDisclosure: () => false }));
      const withdrawn = Object.create(payout);
      Object.defineProperty(withdrawn, 'signal', { value: AbortSignal.abort() });
      await assert.rejects(wallet.preparePrivateClaim(withdrawn), { name: 'AbortError' });
      const grant = new AbortController();
      let entered!: () => void;
      const waiting = new Promise<void>(resolve => { entered = resolve; });
      const preparing = wallet.preparePrivateClaim({ ...payout, signal: grant.signal,
        confirmDisclosure: () => { entered(); return new Promise<boolean>(() => {}); } });
      await waiting;
      grant.abort();
      await assert.rejects(preparing, { name: 'AbortError' });
      await wallet.getHistory(); // Wait for the canceled native operation to release its client.
      assert.equal(lookup.mock.callCount(), 0);
      const duringLookup = new AbortController();
      let started!: () => void, release!: () => void;
      const reading = new Promise<void>(resolve => { started = resolve; });
      const pause = new Promise<void>(resolve => { release = resolve; });
      lookup.mock.mockImplementationOnce(async () => { started(); await pause; return [otherFetched]; });
      const pending = wallet.preparePrivateClaim({ ...payout, signal: duringLookup.signal });
      await reading;
      duringLookup.abort();
      try { await assert.rejects(pending, { name: 'AbortError' }); }
      finally { release(); }
      await wallet.getHistory();
      assert.equal(checkSpent.mock.callCount(), 0);
      assert.equal(await local.notes.get(secondId), null);
      included = false;
      await assert.rejects(wallet.preparePrivateClaim(payout), unavailable('awaiting-inclusion'));
      included = true;
      badProof = true;
      await assert.rejects(wallet.preparePrivateClaim(payout), /inclusion proof/i);
      assert.equal(checkSpent.mock.callCount(), 0);
      badProof = false;
      const otherCreator = new NoteMetadata(otherToken.id(), NoteType.Private, otherNote.metadata().tag());
      assert.notEqual(otherCreator.sender().toString(), otherNote.metadata().sender().toString());
      for (const original of [payout, rawPayout]) {
        lookup.mock.mockImplementationOnce(async () => [new FetchedNote(otherNote.id(), otherCreator, otherProof)]);
        await assert.rejects(wallet.preparePrivateClaim(original), /on-chain commitment/);
      }
      const crossedProof = Uint8Array.from(NoteFile.fromInputNote(InputNote.authenticated(otherNote, proof)).serialize());
      await assert.rejects(wallet.preparePrivateClaim({ ...payout, noteBytes: crossedProof }), /file.*inclusion proof/i);
      spent = block + 1;
      await assert.rejects(wallet.preparePrivateClaim(payout), unavailable('consumed'));
      assert.equal(await local.notes.get(secondId), null);
      spent = undefined;
      const lists = listings.mock.callCount();
      const review = await wallet.preparePrivateClaim({ ...payout, confirmDisclosure(info) {
        assert.deepEqual([info.guardian.url, info.rpc.url, info.prover.url], [network.guardianUrl, network.rpcUrl, network.proverUrl]);
        hostNetwork.proverUrl = 'https://changed-prover.invalid';
        assert.deepEqual([info.action, info.accountId, info.recipientId, info.noteId, info.faucetId, info.amount, info.rpc.noteLookup],
          ['claim', accountId, accountId, secondId, payout.faucetId, 1n, 'input-note-id']);
        return true;
      } });
      assert.equal(listings.mock.callCount(), lists);
      assert.notEqual(review.id, otherDraft.id);
      assert.deepEqual([review.kind, review.visibility, review.noteId, review.recipientId, review.senderId, review.faucetId, review.amount],
        ['claim', 'private', secondId, accountId, otherNote.metadata().sender().toString(), payout.faucetId, 1n]);
      await assert.rejects(wallet.preparePrivateClaim(payout), { code: 'account_busy' });
      spent = block + 2;
      await assert.rejects(wallet.authorize(review.id), unavailable('consumed'));
      assert.equal(sign.mock.callCount(), 0);
      wallet.cancelReview(review.id);
      spent = undefined;
      const approved = await wallet.preparePrivateClaim(rawPayout);
      assert.equal(approved.senderId, otherNote.metadata().sender().toString());
      let expectedApproval = approved.id;
      const localGuardian = new EcdsaSigner(guardian);
      t.mock.method(guardianApi, 'pushDelta', async (delta: ExecutionDelta) => {
        const summary = TransactionSummary.deserialize(Uint8Array.from(Buffer.from(delta.deltaPayload.data, 'base64')));
        assert.equal(summary.toCommitment().toHex(), expectedApproval);
        return { accountId, nonce: delta.nonce, ackScheme: 'ecdsa', ackPubkey: localGuardian.publicKey,
          ackSig: await localGuardian.signCommitment(expectedApproval) };
      });
      useLocalProver(t, local, network.proverUrl);
      const balance = await local.accounts.getBalance(taker.id(), offeredToken.id());
      const uncertain = { code: 'approval_publication_unknown', proposalId: approved.id };
      post.mock.mockImplementationOnce(async () => { throw new TypeError('Guardian write response unavailable'); });
      await assert.rejects(wallet.authorize(approved.id), uncertain);
      signedProposal = approved.id;
      checkSpent.mock.mockImplementationOnce(async () => { throw new TypeError('Nullifier RPC unavailable'); });
      await assert.rejects(wallet.resumeSignedApproval(approved.id), uncertain);
      await wallet.resumeSignedApproval(approved.id);
      await advance(local);
      assert.equal(sign.mock.callCount(), 1);
      assert.equal(await local.accounts.getBalance(taker.id(), offeredToken.id()), balance + payout.amount);
      assert.equal((await local.notes.get(secondId))?.isConsumed(), true);

      // A receipt check should release only this exact completed operation, without synchronizing another payout.
      const handle = saved.at(-1)!;
      const committed = (await local.transactions.list()).find(row => row.id().toHex() === handle.txId)!;
      const updatedAccount = (await local.accounts.get(accountId))!;
      const canonicalState = { ...state, commitment: updatedAccount.to_commitment().toHex(),
        stateJson: { data: Buffer.from(updatedAccount.serialize()).toString('base64') } };
      t.mock.method(guardianApi, 'getState', async () => canonicalState);
      t.mock.method(guardianApi, 'getStateTail', async () => ({ state: canonicalState, queue: [], acceptsSubmissions: true }));
      t.mock.method(guardianApi, 'getCanonicalNonce', async () => ({
        nonce: Number(updatedAccount.nonce().asInt()), commitment: canonicalState.commitment,
      }));
      let canonical = false;
      t.mock.method(guardianApi, 'getDelta', async () => ({ ...drafts.get(approved.id)!, newCommitment: committed.finalAccountState().toHex(),
        status: { status: canonical ? 'canonical' : 'candidate', timestamp: now } }));
      t.mock.method(rpc, 'getBlockHeaderByNumber', async (n?: number) => n === undefined ? { blockNum: () => committed.blockNum() } : header);
      t.mock.method(rpc, 'syncTransactions', async (from: number, to: number) => committed.blockNum() >= from && committed.blockNum() <= to ? [committed] : []);
      const laterNote = nextPayout.result.executedTransaction().userOutputNotes()[0].intoFull()!;
      const laterId = laterNote.id().toString();
      const laterRecord = (await chain.notes.get(laterId))!;
      const disclose = t.mock.fn(() => true);
      const later = { ...payout, noteId: laterId, faucetId: otherToken.id().toString(), amount: 2n, confirmDisclosure: disclose,
        noteBytes: Uint8Array.from(NoteFile.fromInputNote(laterRecord.toInputNote()).serialize()) };
      assert.equal((await wallet.getOperationStatus(handle)).status, 'pending');
      await assert.rejects(wallet.preparePrivateClaim(later), { code: 'account_busy' });
      canonical = true;
      assert.equal((await wallet.getOperationStatus({ ...handle, proposalId: earlierOffer.id })).status, 'unknown');
      const firstReceipt = { status: 'confirmed', receipt: { proposalId: approved.id, txId: handle.txId, block: committed.blockNum() } };
      assert.deepEqual(await wallet.getOperationStatus({ ...handle, scanFrom: handle.scanFrom - 1 }), firstReceipt);
      await assert.rejects(wallet.preparePrivateClaim(later), { code: 'account_busy' });
      assert.equal(disclose.mock.callCount(), 0);
      assert.deepEqual(await wallet.getOperationStatus(handle), firstReceipt);
      lookup.mock.mockImplementation(async (ids: NoteId[]) => {
        assert.deepEqual(ids.map(id => id.toString()), [laterId]);
        assert.equal(disclose.mock.callCount(), 1);
        return [new FetchedNote(laterNote.id(), laterNote.metadata(), laterRecord.inclusionProof()!)];
      });
      checkSpent.mock.mockImplementation(async (n: Word, from: number) => {
        assert.equal(n.toHex(), laterNote.nullifier().toHex());
        assert.equal(from, block);
        return undefined;
      });
      const secondReview = await wallet.preparePrivateClaim(later);
      expectedApproval = secondReview.id;
      assert.equal(secondReview.operation.nonce, approved.operation.nonce + 1);
      await wallet.authorize(secondReview.id);
      await advance(local);
      assert.equal(sign.mock.callCount(), 2);
      assert.equal(await local.accounts.getBalance(taker.id(), otherToken.id()), later.amount);
      assert.equal((await local.notes.get(laterId))?.isConsumed(), true);
    });

    await t.test('a public EVM session reviews recallable funding and refuses recovery when the recipient wins', async t => {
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
                loseWriteAndRead = true;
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
            await assert.rejects(first.authorize(review.id, undefined, undefined, boundary === 'host checkpoint' ? reachDeadline : undefined), /recovery block|reclaim height/i);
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
        loseWriteAndRead = true;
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
      t.mock.method(guardianApi, 'getCanonicalNonce', async () => ({ nonce: Number(latest.nonce().asInt()), commitment: canonicalState.commitment }));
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
      await t.test('a recovery review reserves the session until canceled', () =>
        checkReservation(second, () => second.prepareRecall({ operation, noteId: funding.noteId })));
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
      loseWriteAndRead = true; // The Guardian fixture stores the real approval, then loses both responses.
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
