import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  AdviceMap, AuthSecretKey, FaucetType, FeltArray, MidenClient, Note, NoteFile, NoteMetadata, NoteScript,
  NoteTag, NoteType, Poseidon2, TransactionRequest, TransactionSummary, Word,
} from '@miden-sdk/miden-sdk';
import { GuardianHttpClient } from '@openzeppelin/guardian-client';
import {
  buildConsumeNotesTransactionRequestFromNotes, createMultisigAccount, EcdsaSigner, executeForSummaryAtTip, MultisigClient,
} from '@openzeppelin/miden-multisig-client';
import { buildSwapOfferProposal, restoreSwapOfferProposal } from '../src/miden/swaps/maker.ts';

test('a guarded maker issues the reviewed private SWAP and claims its agreed P2ID return', async t => {
  // Guardian 0.20 frees the summary's block word in browser WASM; Node's native words are GC-owned.
  if (typeof Word.prototype.free !== 'function') {
    Object.defineProperty(Word.prototype, 'free', { value() {}, configurable: true });
    t.after(() => { Reflect.deleteProperty(Word.prototype, 'free'); });
  }
  const chain = await MidenClient.createMock();
  t.after(() => chain[Symbol.asyncDispose]());
  const advance = async () => { await chain.proveBlock(); await chain.syncChain(); };
  await chain.syncChain();
  const owner = AuthSecretKey.ecdsaWithRNG(), guardian = AuthSecretKey.ecdsaWithRNG();
  const { account } = await createMultisigAccount(chain, { threshold: 1, signerCommitments: [owner.publicKey().toCommitment().toHex()],
    guardianCommitment: guardian.publicKey().toCommitment().toHex(), signatureScheme: 'ecdsa', storageMode: 'private' });
  const maker = account.id(), accountId = maker.toString(), taker = (await chain.accounts.create()).id();
  const config = { type: FaucetType.FungibleFaucet, symbol: 'SAME', decimals: 0, maxSupply: 10_000n } as const;
  const offered = (await chain.accounts.create(config)).id(), requested = (await chain.accounts.create(config)).id();
  const offer = { faucetId: offered.toString(), amount: 10n }, request = { faucetId: requested.toString(), amount: 25n };
  const native = (await chain.feeFaucetId()).toString();
  function signatures(commitment: Word): AdviceMap {
    const advice = new AdviceMap(), digest = commitment.toHex();
    for (const key of [owner, guardian]) {
      const index = Poseidon2.hashElements(new FeltArray([...key.publicKey().toCommitment().toFelts(), ...Word.fromHex(digest).toFelts()]));
      advice.insert(index, new FeltArray(key.sign(Word.fromHex(digest)).toPreparedSignature(Word.fromHex(digest))));
    }
    return advice;
  }
  async function claim(note: Note) {
    const { request } = await buildConsumeNotesTransactionRequestFromNotes(chain, [note], { accountId, approvalExpirationDelta: 32 });
    const summary = await executeForSummaryAtTip(chain, accountId, request);
    await chain.transactions.submit(maker, request.extendAdviceMap(signatures(summary.toCommitment())));
    await advance();
  }
  await chain.transactions.mint({ account: offered, to: maker, amount: 100n, type: 'private' });
  await chain.transactions.mint({ account: requested, to: taker, amount: 100n, type: 'private' });
  await advance();
  const [makerFunds] = await chain.notes.listAvailable({ account: maker });
  const [takerFunds] = await chain.notes.listAvailable({ account: taker });
  await chain.transactions.consume({ account: taker, notes: [takerFunds.id()!.toString()] });
  await advance();
  await claim(makerFunds.toNote());

  const local = (await chain.accounts.get(maker))!, nonce = Number(local.nonce().asInt()) + 1;
  const base = local.to_commitment().toHex(), now = new Date().toISOString();
  t.mock.method(GuardianHttpClient.prototype, 'getState', async () => ({ accountId, commitment: base,
    stateJson: { data: Buffer.from(local.serialize()).toString('base64') }, createdAt: now, updatedAt: now }));
  const multisig = await new MultisigClient(chain, {
    guardianEndpoint: 'https://guardian.invalid', midenRpcEndpoint: 'https://rpc.invalid',
  }).load(accountId, new EcdsaSigner(owner));

  const build = (offering = offer, asking = request, intendedNonce = nonce) =>
    buildSwapOfferProposal(chain, multisig, local, intendedNonce, offering, asking, native);
  await assert.rejects(build(offer, offer), /different token issuers/);
  await assert.rejects(build({ ...offer, amount: 101n }), /[Ii]nsufficient balance/);
  await assert.rejects(build(offer, request, nonce - 1), /next nonce/);

  const { draft, files, requestBytes, boundBlock, expiresAt } = await build();
  // A different device has the original files and Guardian summary. Its clock and RNG can advance.
  await advance();
  const second = await MidenClient.createMock({ serializedMockChain: Uint8Array.from(await chain.serializeMockChain()) });
  t.after(() => second[Symbol.asyncDispose]());
  await second.syncChain();
  await second.accounts.import({ file: await chain.accounts.export(accountId) });
  const secondAccount = (await second.accounts.get(accountId))!;
  const secondMultisig = await new MultisigClient(second, {
    guardianEndpoint: 'https://guardian.invalid', midenRpcEndpoint: 'https://rpc.invalid',
  }).load(accountId, new EcdsaSigner(owner));
  const restore = (saved = files) => restoreSwapOfferProposal(second, secondMultisig, secondAccount, nonce, saved, draft.proposal.txSummary, native);
  const recovered = await restore();
  assert.equal(recovered.draft.proposal.txSummary, draft.proposal.txSummary);
  const recoveredSummary = await executeForSummaryAtTip(second, accountId, TransactionRequest.deserialize(recovered.requestBytes));
  assert.equal(recoveredSummary.toCommitment().toHex(), files.proposalId);
  await assert.rejects(restore({ ...files, returnFile: files.offerFile }), /saved swap files/);
  await assert.rejects(restore({ ...files, request: { ...request, amount: 24n } }), /saved swap files/);
  const unsigned = TransactionRequest.deserialize(requestBytes);
  const replay = await executeForSummaryAtTip(chain, accountId, unsigned);
  assert.equal(replay.toCommitment().toHex(), draft.proposal.id);
  assert.equal(expiresAt, boundBlock + 32);
  assert.equal(draft.baseCommitment, base);
  assert.equal(draft.metadata.proposalType, 'swap_offer');
  const wire = TransactionSummary.deserialize(Buffer.from(draft.proposal.txSummary, 'base64'));
  const published = wire.outputNotes().notes().find(output => output.id().toString() === files.noteId)!.intoFull()!;
  const offerFile = NoteFile.deserialize(files.offerFile), decoded = offerFile.noteDetails()!;
  assert.equal(offerFile.afterBlockNum(), boundBlock);
  const delivered = new Note(decoded.assets(), new NoteMetadata(maker, NoteType.Private, offerFile.noteTag()!), decoded.recipient());
  assert.deepEqual(published.serialize(), delivered.serialize());
  assert.equal(delivered.script().root().toHex(), NoteScript.swap().root().toHex());
  assert.equal(delivered.metadata().noteType(), NoteType.Private);
  const issued = await chain.transactions.submit(maker, unsigned.extendAdviceMap(signatures(replay.toCommitment())));
  await advance();
  assert.equal(issued.result.executedTransaction().userOutputNotes()[0].id().toString(), files.noteId);
  assert.equal(await chain.accounts.getBalance(maker, offered), 90n);

  // The standard VM SWAP runs on the taker. Its output is partial and its sender was unknown to the maker at review time.
  const fill = await chain.transactions.consume({ account: taker, notes: [files.noteId] });
  await advance();
  const returned = fill.result.executedTransaction().userOutputNotes()[0];
  const saved = NoteFile.deserialize(files.returnFile), details = saved.noteDetails()!;
  const tag = NoteTag.withAccountTarget(maker);
  assert.equal(saved.noteTag()!.asU32(), tag.asU32());
  const payback = new Note(details.assets(), new NoteMetadata(taker, NoteType.Private, tag), details.recipient());
  assert.equal(returned.id().toString(), payback.id().toString());
  assert.equal(details.recipient().script().root().toHex(), NoteScript.p2id().root().toHex());
  assert.equal(await chain.accounts.getBalance(taker, offered), 10n);
  assert.equal(await chain.accounts.getBalance(taker, requested), 75n);
  await claim(payback);
  assert.equal(await chain.accounts.getBalance(maker, requested), 25n);
});
