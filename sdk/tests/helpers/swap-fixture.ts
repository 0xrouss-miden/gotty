import { mockDeployment } from './network.ts';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import {
  AdviceMap, AuthSecretKey, FaucetType, FeltArray, FetchedNote, MidenClient, Note, NoteDetails, NoteFile,
  NoteMetadata, NoteType, OutputNote, Poseidon2, TransactionSummary, type AccountFile,
} from '@miden-sdk/miden-sdk';
import {
  buildConsumeNotesTransactionRequestFromNotes, createMultisigAccount, executeForSummaryAtTip, requestBoundBlockNum,
} from '@openzeppelin/miden-multisig-client';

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
  async function consume(client: MidenClient, note: Note, check?: (summary: TransactionSummary) => void, operator = guardian) {
    const { request, salt } = await buildConsumeNotesTransactionRequestFromNotes(client, [note], options);
    const summary = await executeForSummaryAtTip(client, accountId, request);
    check?.(TransactionSummary.deserialize(summary.serialize()));
    const commitment = summary.toCommitment();
    const advice = new AdviceMap();
    for (const key of [owner, operator]) {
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
  const network = { guardianCommitment: guardian.publicKey().toCommitment().toHex(), guardianUrl: 'https://guardian.invalid', rpcUrl: 'https://rpc.invalid',
    proverUrl: 'https://prover.invalid', tokenId: pay.faucetId };
  const services = { ...network, network: 'testnet' as const, prover: { url: network.proverUrl, receives: 'transaction-witness' as const } };
  async function openDevice(source: MidenClient, file: AccountFile) {
    const client = await MidenClient.createMock({ serializedMockChain: Uint8Array.from(await source.serializeMockChain()) });
    t.after(() => client[Symbol.asyncDispose]());
    await client.syncChain();
    await client.accounts.import({ file });
    mockDeployment(t, client);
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
