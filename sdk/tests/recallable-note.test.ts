import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  Address, AdviceMap, AssetCallbackFlag, AuthSecretKey, Endpoint, FeltArray, MidenClient, Note, NoteAndArgs, NoteAndArgsArray, NoteAttachment,
  NoteMetadata, NoteTag, NoteType, Poseidon2, RpcClient, TransactionSummary, Word, type AccountId, type TransactionRequest,
} from '@miden-sdk/miden-sdk';
import { GuardianHttpClient } from '@openzeppelin/guardian-client';
import {
  buildConsumeNotesTransactionRequestFromNotes, buildP2idTransactionRequest, createMultisigAccount,
  EcdsaSigner, executeForSummaryAtTip, MultisigClient,
} from '@openzeppelin/miden-multisig-client';
import { midenTestnet } from '../src/index.ts';
import { buildLocalProposal } from '../src/miden/proposals/local.ts';
import { reviewFungibleEffects } from '../src/miden/transactions/vault-effects.ts';
import { buildRecallablePublicNote, verifyRecallableFundingOutput } from '../src/miden/notes/recallable.ts';
import { mintCallbackFungible } from './helpers/callback-fungible-funding.ts';

test('Guardian rebuilds a callback-enabled public P2IDE and the first eligible account can consume it once', async t => {
  const chain = await MidenClient.createMock();
  t.after(() => chain[Symbol.asyncDispose]());
  await chain.syncChain();
  const mine = async () => { await chain.proveBlock(); await chain.syncChain(); };
  const owner = AuthSecretKey.ecdsaWithRNG(), guardian = AuthSecretKey.ecdsaWithRNG();
  const { account } = await createMultisigAccount(chain, { threshold: 1, signerCommitments: [owner.publicKey().toCommitment().toHex()],
    guardianCommitment: guardian.publicKey().toCommitment().toHex(), signatureScheme: 'ecdsa', storageMode: 'private' });
  const sender = account.id(), recipient = (await chain.accounts.create()).id(), outsider = (await chain.accounts.create()).id();
  const senderId = sender.toString(), recipientId = recipient.toString(), ownerSigner = new EcdsaSigner(owner);
  const faucet = await mintCallbackFungible(chain, sender, 100n);
  const faucetId = faucet.toString(), amount = 17n;

  async function submitAsSender(request: TransactionRequest, summary: TransactionSummary) {
    const digest = summary.toCommitment(), approvals = new AdviceMap();
    for (const key of [owner, guardian]) {
      const index = Poseidon2.hashElements(new FeltArray([...key.publicKey().toCommitment().toFelts(), ...digest.toFelts()]));
      approvals.insert(index, new FeltArray(key.sign(digest).toPreparedSignature(digest)));
    }
    return chain.transactions.submit(sender, request.extendAdviceMap(approvals));
  }
  async function consumeAsSender(note: Note) {
    const { request } = await buildConsumeNotesTransactionRequestFromNotes(chain, [note], { accountId: senderId, approvalExpirationDelta: 32 });
    return { request, summary: await executeForSummaryAtTip(chain, senderId, request) };
  }
  await mine();
  const [deposit] = await chain.notes.listAvailable({ account: sender });
  const funds = await consumeAsSender(deposit.toNote());
  await submitAsSender(funds.request, funds.summary);
  await mine();
  const local = (await chain.accounts.get(sender))!, base = local.to_commitment().toHex(), time = new Date(0).toISOString();
  t.mock.method(GuardianHttpClient.prototype, 'getState', async () => ({ accountId: senderId, commitment: base,
    stateJson: { data: Buffer.from(local.serialize()).toString('base64') }, createdAt: time, updatedAt: time }));
  const endpoints = { guardianEndpoint: 'https://guardian.invalid', midenRpcEndpoint: 'https://rpc.invalid' };
  const multisig = await new MultisigClient(chain, endpoints).load(senderId, ownerSigner);
  const rpc = new RpcClient(new Endpoint(endpoints.midenRpcEndpoint));
  const tip = await chain.getSyncHeight(), height = tip + 5;
  const terms = { senderId, recipientId, faucetId, amount, reclaimAtBlock: height };
  const transfer = { recipient: recipientId, faucetId, amount, reclaimAtBlock: height, visibility: 'public' as const };
  const build = async (input: Parameters<typeof buildLocalProposal>[6]) => {
    const current = (await chain.accounts.get(sender))!;
    return buildLocalProposal(chain, rpc, multisig, ownerSigner, Number(current.nonce().asInt()) + 1,
      current.to_commitment().toHex(), input, new AbortController().signal);
  };
  for (const invalid of [0, -1, 3.5, Number.NaN, 2 ** 32, '+3', null, undefined]) {
    await assert.rejects(build({ ...transfer, reclaimAtBlock: invalid as number }), /positive absolute/);
  }
  await assert.rejects(build({ ...transfer, reclaimAtBlock: tip }), /after the funding/);
  await assert.rejects(build({ ...transfer, recipient: senderId }), /different recipient/);
  // @ts-expect-error A JavaScript caller can still supply a recall height on a private transfer.
  await assert.rejects(build({ ...transfer, visibility: 'private' }), /public note/);
  const lastHeight = await build({ ...transfer, reclaimAtBlock: 0xffff_ffff });
  assert.equal(verifyRecallableFundingOutput(TransactionSummary.deserialize(Buffer.from(lastHeight.proposal.txSummary, 'base64')),
    { ...terms, reclaimAtBlock: 0xffff_ffff }), await multisig.getP2idNoteId(lastHeight.proposal));

  // Reconstruct from Guardian's published metadata and recompute the VM summary, as an independent device would.
  async function fund(checkOfficialImport = false) {
    const draft = await build(transfer), meta = draft.metadata;
    assert.equal(meta.proposalType, 'p2id');
    assert.equal(meta.reclaimHeight, height);
    assert.equal('timelockHeight' in meta, false);
    const { request } = await buildP2idTransactionRequest(chain, senderId, meta.recipientId!, meta.faucetId!, BigInt(meta.amount!), {
      noteType: NoteType.Public, salt: Word.fromHex(meta.salt!), boundBlockNum: meta.boundBlockNum,
      approvalExpirationDelta: 32, reclaimHeight: meta.reclaimHeight, timelockHeight: meta.timelockHeight,
    });
    const summary = await executeForSummaryAtTip(chain, senderId, request);
    assert.deepEqual(Buffer.from(summary.serialize()), Buffer.from(draft.proposal.txSummary, 'base64'));
    assert.equal(summary.toCommitment().toHex(), draft.proposal.id);
    const [output] = request.expectedOutputOwnNotes();
    assert.deepEqual(buildRecallablePublicNote(summary, terms).serialize(), output.serialize());
    const id = verifyRecallableFundingOutput(summary, terms);
    assert.equal(id, await multisig.getP2idNoteId(draft.proposal));
    assert.equal(reviewFungibleEffects(summary, { accountId: senderId, outputId: id, feeFaucetId: (await chain.feeFaucetId()).toString(),
      changes: [[faucetId, -amount]] }), 0n);
    if (checkOfficialImport) await t.test('Guardian imports and signs only the original absolute reclaim height', async sub => {
      // Only upstream import/sign need this browser API. The native binding GC-owns its block words.
      const getCommitment = TransactionSummary.prototype.blockCommitment;
      sub.mock.method(TransactionSummary.prototype, 'blockCommitment', function (this: TransactionSummary) {
        const word = getCommitment.call(this);
        if (!word.free) Object.defineProperty(word, 'free', { value() {} });
        return word;
      });
      const envelope = { ...draft.proposal, commitment: draft.proposal.id, txSummaryBase64: draft.proposal.txSummary };
      const changed = { ...envelope, metadata: { ...envelope.metadata, reclaimHeight: height + 1 } };
      await assert.rejects(multisig.importProposal(JSON.stringify(changed)), /metadata does not match tx_summary/);
      const imported = await multisig.importProposal(JSON.stringify(envelope));
      await multisig.signProposalOffline(imported.id);
      assert.equal(multisig.listProposals().find(entry => entry.id === draft.proposal.id)?.signatures.length, 1);
    });
    await submitAsSender(request, summary);
    await mine();
    return { note: output, summary };
  }
  const first = await fund(true), second = await fund();
  assert.notEqual(first.note.id().toString(), second.note.id().toString());
  assert.equal(await chain.accounts.getBalance(sender, faucet), 100n - 2n * amount);

  await t.test('the testnet USDCx issuer produces the same P2IDE bytes as Guardian', async () => {
    const native = Address.fromBech32(midenTestnet.tokenId).accountId().toString();
    assert.equal(native, '0x4cbdcaffe75f0a317482224dae6436');
    const { request } = await buildP2idTransactionRequest(chain, senderId, recipientId, native, amount, {
      noteType: NoteType.Public, salt: Word.newFromFelts(first.summary.userParams().slice(2)), reclaimHeight: height,
    });
    const [official] = request.expectedOutputOwnNotes();
    assert.equal(official.assets().fungibleAssets()[0].callbacks(), AssetCallbackFlag.Enabled);
    assert.deepEqual(buildRecallablePublicNote(first.summary, { ...terms, faucetId: native }).serialize(), official.serialize());
  });

  await t.test('reduced funding retains the same commitment and different funding terms or note bytes are refused', async () => {
    for (const other of [{ recipientId: outsider.toString() }, { senderId: outsider.toString() }, { faucetId: (await chain.feeFaucetId()).toString() },
      { amount: amount + 1n }, { reclaimAtBlock: height + 1 }]) {
      assert.throws(() => verifyRecallableFundingOutput(first.summary, { ...terms, ...other }), /funding output differs/);
    }
    const { note, summary } = first, body = Buffer.from(summary.serialize()), original = Buffer.from(note.serialize());
    const start = body.indexOf(original), end = start + original.length;
    assert.ok(start > 0 && body[start - 1] === 0);
    // Miden 0.19 exposes no PartialNote constructor. Preserve its full metadata and assets in the protocol's partial encoding.
    const metadataEnd = 1 + 1 + 15 + 4, assetsEnd = original.indexOf(note.script().serialize(), metadataEnd);
    assert.ok(assetsEnd > metadataEnd);
    const reduced = TransactionSummary.deserialize(Buffer.concat([body.subarray(0, start - 1), Buffer.of(1), original.subarray(0, metadataEnd),
      note.recipient().digest().serialize(), original.subarray(metadataEnd, assetsEnd), Buffer.of(0), body.subarray(end)]));
    assert.equal(reduced.toCommitment().toHex(), summary.toCommitment().toHex());
    assert.ok(!reduced.outputNotes().notes()[0].intoFull());
    assert.equal(verifyRecallableFundingOutput(reduced, terms), note.id().toString());
    async function otherStandardNote(heights: { reclaimHeight?: number; timelockHeight?: number }) {
      const salt = Word.newFromFelts(summary.userParams().slice(2));
      const { request } = await buildP2idTransactionRequest(chain, senderId, recipientId, faucetId, amount, { salt, ...heights });
      return request.expectedOutputOwnNotes()[0];
    }
    for (const changed of [
      await otherStandardNote({}),
      await otherStandardNote({ reclaimHeight: height, timelockHeight: height }),
      new Note(note.assets(), new NoteMetadata(sender, NoteType.Public, new NoteTag(0)), note.recipient()),
      Note.withAttachments(note.assets(), note.metadata(), note.recipient(), [new NoteAttachment()]),
    ]) {
      const replaced = TransactionSummary.deserialize(Buffer.concat([
        body.subarray(0, start), changed.serialize(), body.subarray(end),
      ]));
      assert.throws(() => verifyRecallableFundingOutput(replaced, terms), /funding output differs/);
    }
  });

  // A regular wallet already has its signature, so execute its script locally without applying the result.
  const tryConsume = async (actor: AccountId, note: Note) => {
    const request = (await chain.feeAwareTransactionRequestBuilder(actor)).withInputNotes(new NoteAndArgsArray([new NoteAndArgs(note)])).build();
    return chain.transactions.executeRequest(actor, request);
  };
  while (await chain.getSyncHeight() < height - 1) await mine();
  assert.equal(await chain.getSyncHeight(), height - 1);
  await assert.rejects(consumeAsSender(first.note), /reclaim|target account/i);
  await tryConsume(recipient, first.note);
  await mine();
  assert.equal(await chain.getSyncHeight(), height);
  await consumeAsSender(first.note);
  await tryConsume(recipient, first.note);
  await assert.rejects(tryConsume(outsider, first.note), /reclaim|target account/i);
  await mine();
  assert.equal(await chain.getSyncHeight(), height + 1);
  const reclaim = await consumeAsSender(first.note);
  await submitAsSender(reclaim.request, reclaim.summary);
  await chain.transactions.consume({ account: recipient, notes: [second.note.id().toString()] });
  await mine();
  for (const note of [first.note, second.note]) {
    assert.equal((await chain.notes.get(note.id().toString()))!.isConsumed(), true);
  }
  await assert.rejects(chain.transactions.consume({ account: recipient, notes: [first.note.id().toString()] }), /consumed/i);
  await assert.rejects(consumeAsSender(second.note), /consumed/i);
  assert.equal(await chain.accounts.getBalance(sender, faucet), 100n - amount);
  assert.equal(await chain.accounts.getBalance(recipient, faucet), amount);
});
