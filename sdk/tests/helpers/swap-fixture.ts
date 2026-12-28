import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import {
  AdviceMap, AuthSecretKey, FaucetType, FeltArray, FetchedNote, MidenClient, Note, NoteDetails, NoteFile,
  NoteMetadata, NoteType, OutputNote, Poseidon2, RpcClient, TransactionProver, TransactionSummary, Word,
  type AccountFile, type NoteId,
} from '@miden-sdk/miden-sdk';
import {
  buildConsumeNotesTransactionRequestFromNotes, createMultisigAccount, EcdsaSigner, executeForSummaryAtTip,
  MultisigClient, requestBoundBlockNum,
} from '@openzeppelin/miden-multisig-client';
import {
  GuardianHttpClient, GuardianHttpError, SESSION_REQUEST_VERSION, type DeltaObject, type DeltaProposalRequest,
  type SignProposalRequest,
} from '@openzeppelin/guardian-client';
import { MidenPilotWallet } from '@gotty/miden/miden';
import type { AccountSigner } from '../../src/miden/guardian/authority.ts';

export function useLocalProver(t: TestContext, device: MidenClient, expectedEndpoint?: string) {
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

/** Switch from a blocked module to a worker that loads but cannot prove. */
export function unavailableWorker(t: TestContext, blocked = true) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'Worker');
  Object.defineProperty(globalThis, 'Worker', { configurable: true, value: class {
    onmessage?: (event: { data: unknown }) => void;
    constructor() { if (blocked) throw new Error('Proof worker unavailable on this device'); }
    postMessage(data: unknown) {
      queueMicrotask(() => this.onmessage?.({ data: data === 'initialize' ? 'ready' : null }));
    }
    terminate() { this.onmessage = undefined; }
  } });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'Worker', previous);
    else Reflect.deleteProperty(globalThis, 'Worker');
  });
  return (available = true) => { blocked = !available; };
}

/** Each suite starts with its own funded mock chain and disposable devices. */
export async function createSwapChain(t: TestContext) {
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
  const full = NoteFile.fromInputNote(record.toInputNote()).serialize();
  const tagged = NoteFile.fromOutputNote(OutputNote.full(note)).serialize();
  const bare = NoteFile.fromNoteDetails(new NoteDetails(note.assets(), note.recipient())).serialize();
  const expectedReturn = new Note(makerReturn.noteDetails.assets(),
    new NoteMetadata(taker.id(), NoteType.Private, makerReturn.tag), makerReturn.noteDetails.recipient());
  return {
    accountFile, accountId, advance, bare, chain, consume, expectedReturn, full, guardian, header, maker,
    makerReturn, network, nextPayout, note, noteId, offeredToken, openDevice, options, otherProof, otherToken, owner,
    pay, proof, receive, request, requestedToken, rpcNote, secondId, services, tagged, taker,
  };
}

/** The multisig client calls Word.free() when reading a summary's bound block. Node's native words are GC-owned. */
export function supportNativeSummary(t: TestContext) {
  if (typeof Word.prototype.free !== 'function') {
    Object.defineProperty(Word.prototype, 'free', { value() {}, configurable: true });
    t.after(() => { Reflect.deleteProperty(Word.prototype, 'free'); });
  }
}

/** The local Guardian stores wire responses. The pinned clients sign and execute real proposals. */
export async function createGuardianFixture(t: TestContext, signCommitmentWithSignal?: AccountSigner['signCommitmentWithSignal']) {
  const base = await createSwapChain(t);
  const {
    accountFile, accountId, chain, header, network, noteId, openDevice, otherProof, owner, rpcNote, secondId,
  } = base;
  const device = await openDevice(chain, accountFile);
  const account = (await device.accounts.get(accountId))!;
  const signer = new EcdsaSigner(owner);
  if (signCommitmentWithSignal) Object.assign(signer, { signCommitmentWithSignal });
  const now = new Date().toISOString();
  const commitment = account.to_commitment().toHex();
  const state = { accountId, commitment, stateJson: { data: Buffer.from(account.serialize()).toString('base64') },
    createdAt: now, updatedAt: now };
  const drafts = new Map<string, DeltaObject>();
  const controls = {
    changedMetadata: undefined as DeltaObject['deltaPayload']['metadata'] | undefined,
    loseWriteAndRead: false, loseRead: false, loseApprovalResponse: false, losePreflight: false,
    acceptsSubmissions: true, pauseWhileSigning: false, walletAllowed: false, allowJournal: false,
  };
  const signedBy = signer.signCommitment.bind(signer);
  const guardianApi = GuardianHttpClient.prototype;
  const publishOverHttp = guardianApi.pushDeltaProposal;
  // The local Guardian holds pending wire responses. Its clients generate and verify the actual proposals.
  t.mock.method(guardianApi, 'getStatus', async () => ({ status: 'ok', environment: 'testnet', version: '0.22.0',
    sessions: { requestAuthVersion: SESSION_REQUEST_VERSION } }));
  t.mock.method(guardianApi, 'lookupAccountByKeyCommitment', async () => ({ accounts: [{ accountId }] }));
  t.mock.method(guardianApi, 'getState', async () => state);
  t.mock.method(guardianApi, 'getStateTail', async () => ({ state, queue: [], acceptsSubmissions: controls.acceptsSubmissions }));
  t.mock.method(guardianApi, 'getCanonicalNonce', async () => {
    if (controls.losePreflight) { controls.losePreflight = false; throw new Error('Account status unavailable'); }
    return { accountId, nonce: Number(account.nonce().asInt()), commitment };
  });
  const listings = t.mock.method(guardianApi, 'getDeltaProposals', async () => [...drafts.values()]);
  t.mock.method(guardianApi, 'getDeltaProposal', async (_account: string, id: string) => {
    if (controls.loseRead) { controls.loseRead = false; throw new Error('Read response lost'); }
    const draft = drafts.get(id);
    if (!draft) throw new GuardianHttpError(404, 'Not found', JSON.stringify({
      code: 'proposal_not_found', message: 'Unknown proposal', meta: { retryable: false },
    }));
    return controls.changedMetadata ? { ...draft, deltaPayload: { ...draft.deltaPayload, metadata: controls.changedMetadata } } : draft;
  });
  const post = t.mock.method(guardianApi, 'pushDeltaProposal', async ({ accountId, nonce, deltaPayload }: DeltaProposalRequest) => {
    const proposed = TransactionSummary.deserialize(Uint8Array.from(Buffer.from(deltaPayload.txSummary.data, 'base64')));
    const id = proposed.toCommitment().toHex();
    const delta: DeltaObject = drafts.get(id) ?? { accountId, nonce, deltaPayload, prevCommitment: deltaPayload.baseCommitment ?? commitment,
      status: { status: 'pending', timestamp: now, proposerId: signer.commitment,
        cosignerSigs: deltaPayload.signatures.map(entry => ({ ...entry, timestamp: now })) } };
    drafts.set(id, delta);
    if (controls.loseWriteAndRead) {
      controls.loseWriteAndRead = false; controls.loseRead = true;
      throw new Error('Creation response lost');
    }
    return { commitment: id, delta };
  });
  const put = t.mock.method(guardianApi, 'signDeltaProposal', async (request: SignProposalRequest) => {
    const delta = drafts.get(request.commitment)!;
    assert.equal(delta.accountId, request.accountId);
    assert.equal(delta.status.status, 'pending');
    delta.status.cosignerSigs = [{ signerId: signer.commitment, signature: request.signature, timestamp: now }];
    if (controls.loseApprovalResponse) {
      controls.loseApprovalResponse = false;
      throw new GuardianHttpError(409, 'Conflict', JSON.stringify({
        code: 'proposal_already_signed', message: 'Approval recorded', meta: { retryable: false },
      }));
    }
    return delta;
  });
  const guardianId = base.guardian.publicKey().toCommitment().toHex();
  t.mock.method(MultisigClient.prototype, 'startSession', async () => ({ storeId: `${guardianId}:${signer.commitment}`.toLowerCase() }));
  t.mock.method(MultisigClient.prototype, 'endSession', async () => true);
  t.mock.method(RpcClient.prototype, 'syncNotes', async () => ({ notes: () => [] }));
  const approvals = t.mock.method(signer, 'signCommitment', async (id: string) => {
    if (!controls.walletAllowed) throw new Error('Wallet declined');
    if (controls.pauseWhileSigning) controls.acceptsSubmissions = false;
    return signedBy(id);
  });
  supportNativeSummary(t);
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
  const session = await MidenPilotWallet.open({ ...network, tokenId: (await device.feeFaucetId()).toString() },
    signer, () => {}, () => {}, { onOperationUpdate: () => { if (!controls.allowJournal) throw new Error('Journal unavailable'); } });
  t.after(() => session.close());
  return {
    ...base,
    account, approvals, commitment, controls, device, drafts, earlierOffer, guardianApi, listings, lookedUp, now,
    otherDraft, otherFetched, otherNote, post, previous, publishOverHttp, put, session, signer, state,
  };
}
