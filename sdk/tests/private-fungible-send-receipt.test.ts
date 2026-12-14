import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import {
  AdviceMap, AuthSecretKey, Endpoint, FaucetType, Felt, FeltArray, FungibleAsset, InputNote, MidenClient, Note, NoteArray,
  NoteAssets, NoteDetails, NoteFile, NoteInclusionProof, NoteMetadata, NoteRecipient, NoteScript, NoteStorage, NoteTag, NoteType, Poseidon2,
  RpcClient, TransactionSummary, VaultAsset, Word, type AccountId, type TransactionRequest,
} from '@miden-sdk/miden-sdk';
import { GuardianHttpClient, type DeltaObject } from '@openzeppelin/guardian-client';
import { buildConsumeNotesTransactionRequestFromNotes, createMultisigAccount, executeForSummaryAtTip } from '@openzeppelin/miden-multisig-client';
import { verifyPrivateNonFungibleOutput } from '../src/miden/transactions/private-output.ts';
import { privateSendReceipt, readPrivateSendFile } from '../src/miden/operation-recovery/private-receipt.ts';
import type { PrivateFungibleNoteFile, PrivateNonFungibleNoteFile } from '../src/miden/notes/types.ts';
import type { OperationHandle } from '../src/miden/operation-recovery/types.ts';
import { mintNonFungibleFixture } from './helpers/non-fungible-funding.ts';

test('a saved private P2ID proves its entire two-issuer payment and fee in the payer’s included transaction', t => verifyReceipt(t, 'fungible'));
test('a minted non-fungible asset has a funding receipt only for its own included private P2ID', t => verifyReceipt(t, 'nonFungible'));

async function verifyReceipt(t: TestContext, kind: 'fungible' | 'nonFungible') {
  const chain = await MidenClient.createMock();
  t.after(() => chain[Symbol.asyncDispose]());
  const mine = async () => { await chain.proveBlock(); await chain.syncChain(); };
  await chain.syncChain();
  const owner = AuthSecretKey.ecdsaWithRNG(), guardianKey = AuthSecretKey.ecdsaWithRNG();
  const guardianCommitment = guardianKey.publicKey().toCommitment().toHex();
  const { account } = await createMultisigAccount(chain, { threshold: 1, signerCommitments: [owner.publicKey().toCommitment().toHex()],
    guardianCommitment, signatureScheme: 'ecdsa', storageMode: 'private' });
  const payer = account.id(), target = (await chain.accounts.create()).id();
  async function submit(request: TransactionRequest) {
    const summary = await executeForSummaryAtTip(chain, payer.toString(), request);
    const commitment = summary.toCommitment(), advice = new AdviceMap();
    for (const signer of [owner, guardianKey]) {
      const key = Poseidon2.hashElements(new FeltArray([...signer.publicKey().toCommitment().toFelts(), ...commitment.toFelts()]));
      advice.insert(key, new FeltArray(signer.sign(commitment).toPreparedSignature(commitment)));
    }
    return { summary, ...await chain.transactions.submit(payer, request.extendAdviceMap(advice)) };
  }
  const faucets: AccountId[] = [];
  for (const symbol of ['ONE', 'TWO']) {
    const id = (await chain.accounts.create({ type: FaucetType.FungibleFaucet, symbol, decimals: 0, maxSupply: 10_000n })).id();
    faucets.push(id);
    await chain.transactions.mint({ account: id, to: payer, amount: 2_000n, type: 'private' });
  }
  const piece = kind === 'nonFungible' ? (await mintNonFungibleFixture(chain, payer)).asset : undefined;
  await mine();
  const notes = await chain.notes.listAvailable({ account: payer });
  await submit((await buildConsumeNotesTransactionRequestFromNotes(chain, notes.map(n => n.toNote()), { accountId: payer.toString() })).request);
  await mine();
  const [native, other] = faucets, accountId = payer.toString(), recipientId = target.toString();
  const recipient = NoteRecipient.fromScript(NoteScript.p2id(), new NoteStorage(new FeltArray([target.suffix(), target.prefix(), new Felt(0n), new Felt(0n)])));
  const metadata = new NoteMetadata(payer, NoteType.Private, NoteTag.withAccountTarget(target));
  const payment = (otherAmount: bigint) => new Note(new NoteAssets([new FungibleAsset(native, 501n), new FungibleAsset(other, otherAmount)]), metadata, recipient);
  const note = piece ? new Note(new NoteAssets([piece]), metadata, recipient) : payment(43n);
  // MockChain has no base fee. Include the real public TX_FEE note so the same issuer pays 501 + 7.
  const feeScript = await chain.compile.noteScript({ code: '@note_script\npub proc main exec.::miden::standards::notes::tx_fee::main end' });
  const fee = new Note(new NoteAssets([new FungibleAsset(native, 7n)]), new NoteMetadata(payer, NoteType.Public, new NoteTag(0xfee)),
    NoteRecipient.fromScript(feeScript, new NoteStorage(new FeltArray([]))));
  const outputs = new NoteArray();
  outputs.push(note);
  outputs.push(fee);
  const request = (await chain.feeAwareTransactionRequestBuilder(payer, { approvalExpirationDelta: 40 })).withOwnOutputNotes(outputs).build();
  const anchor = (await chain.transactions.captureAnchor(request)).blockHeader();
  const { summary, result, txId } = await submit(request);
  const execution = result.executedTransaction();
  const operation: OperationHandle = { version: 1, network: 'testnet', accountId, guardianCommitment,
    nonce: Number(execution.finalAccountHeader().nonce().asInt()), proposalId: summary.toCommitment().toHex(), scanFrom: anchor.blockNum() };
  function backup(output: Note) {
    const file = NoteFile.fromExpectedNote(new NoteDetails(output.assets(), output.recipient()), metadata.tag(), anchor.blockNum());
    return { proposalId: operation.proposalId, senderId: accountId, recipientId, noteId: output.id().toString(),
      bytes: Uint8Array.from(file.serialize()) };
  }
  const fungibles = (amount: bigint) => [{ faucetId: native.toString(), amount: 501n }, { faucetId: other.toString(), amount }];
  const descriptor = (asset: VaultAsset) => ({ issuerId: asset.faucetId().toString(), vaultKey: asset.vaultKey().toHex(), value: asset.intoWord().toHex() });
  const original: PrivateFungibleNoteFile | PrivateNonFungibleNoteFile = piece ?
    { ...backup(note), asset: descriptor(piece) } : { ...backup(note), assets: fungibles(43n) };
  await chain.notes.import(NoteFile.deserialize(original.bytes));
  await mine();
  assert.equal(await chain.accounts.getBalance(payer, native), piece ? 1_993n : 1_492n);
  if (piece) assert.equal((await chain.accounts.get(payer))!.vault().nonFungibleAssets().length, 0);
  else assert.equal(await chain.accounts.getBalance(payer, other), 1_957n);
  const inclusion = (await chain.notes.get(original.noteId))!.inclusionProof()!;
  const included = (await chain.transactions.captureAnchor(request)).blockHeader();
  assert.equal(inclusion.location().blockNum(), included.blockNum());
  const expected = { noteId: original.noteId, txId: txId.toHex(), block: included.blockNum() };

  // Serve only the Guardian delta and the account transaction/block read APIs from the local chain.
  const guardian = new GuardianHttpClient('http://127.0.0.1:1'), rpc = new RpcClient(new Endpoint('http://127.0.0.1:1'));
  t.mock.method(rpc, 'getNotesById', () => assert.fail('A funding receipt must never look up a private note ID'));
  const delta: DeltaObject = { accountId, nonce: operation.nonce, prevCommitment: execution.initialAccountHeader().to_commitment().toHex(),
    newCommitment: execution.finalAccountHeader().to_commitment().toHex(), status: { status: 'canonical', timestamp: '' },
    deltaPayload: { txSummary: { data: Buffer.from(summary.serialize()).toString('base64') }, signatures: [] } };
  const stored = t.mock.method(guardian, 'getDelta', async (id: string, nonce: number) => {
    assert.deepEqual([id, nonce], [accountId, operation.nonce]);
    return delta;
  });
  t.mock.method(rpc, 'getBlockHeaderByNumber', async (block?: number) => block === operation.scanFrom ? anchor : included);
  const scan = t.mock.method(rpc, 'syncTransactions', async (from: number, to: number, ids: AccountId[]) => {
    assert.deepEqual(ids.map(id => id.toString()), [accountId]);
    return from <= expected.block && expected.block <= to ? [{ id: () => txId, blockNum: () => expected.block, accountId: () => payer }] : [];
  });
  const lookup = (file: PrivateFungibleNoteFile | PrivateNonFungibleNoteFile, handle = operation, feeIssuer = native.toString()) =>
    privateSendReceipt(guardian, rpc, handle, readPrivateSendFile(file, handle), feeIssuer, () => {});

  const authenticated = { ...original, bytes: Uint8Array.from(NoteFile.fromInputNote(InputNote.authenticated(note, inclusion)).serialize()) };
  assert.deepEqual(await lookup(authenticated, { ...operation, txId: expected.txId, txExpiresAt: expected.block }), expected);
  const wrongProof = NoteFile.fromInputNote(InputNote.authenticated(note, NoteInclusionProof.mockAtBlock(expected.block)));
  assert.equal(await lookup({ ...original, bytes: Uint8Array.from(wrongProof.serialize()) }), null);
  if ('asset' in original) {
    const mutable = { ...original, bytes: original.bytes.slice(), asset: { ...original.asset } };
    const pending = lookup(mutable);
    mutable.asset.value = original.asset.vaultKey;
    mutable.bytes.fill(0);
    assert.deepEqual(await pending, expected);
  } else {
    const mutable = { ...original, bytes: original.bytes.slice(), assets: original.assets.map(asset => ({ ...asset })) };
    const pending = lookup(mutable);
    mutable.bytes.fill(0);
    mutable.assets[0].amount++;
    assert.deepEqual(await pending, expected);
  }
  const reads = stored.mock.callCount(), scans = scan.mock.callCount();
  if ('asset' in original) {
    const asset = original.asset;
    for (const file of [original, authenticated]) {
      assert.throws(() => lookup({ ...file, asset: { ...asset, value: asset.vaultKey } }), /differs/);
      for (const extra of [{ assets: fungibles(43n) }, { amount: 1n }, { faucetId: asset.issuerId }]) {
        assert.throws(() => lookup({ ...file, ...extra }), /exactly once/);
      }
      assert.throws(() => lookup({ ...file, senderId: recipientId }), /sender/);
      assert.throws(() => lookup({ ...file, proposalId: original.noteId }), /payment/);
    }
  } else {
    const [first, second] = original.assets;
    for (const file of [original, authenticated]) {
      assert.throws(() => lookup({ ...file, assets: [second, first] }), /order/i);
    }
    for (const assets of [[first], [first, first], [{ ...first, amount: 508n }, second]]) {
      assert.throws(() => lookup({ ...original, assets }));
    }
  }
  for (const [tag, from] of [[metadata.tag(), expected.block + 20], [new NoteTag(0), anchor.blockNum()]] as const) {
    const file = NoteFile.fromExpectedNote(new NoteDetails(note.assets(), note.recipient()), tag, from);
    assert.throws(() => lookup({ ...original, bytes: Uint8Array.from(file.serialize()) }), /discovery tag or initial block/);
  }
  assert.equal(stored.mock.callCount(), reads);
  if (piece) {
    const limbs = piece.intoWord().toU64s();
    limbs[3]++;
    const changed = VaultAsset.nonFungible({ key: piece.vaultKey(), value: new Word(limbs) });
    const unfunded = new Note(new NoteAssets([changed]), metadata, recipient);
    assert.equal(await lookup({ ...backup(unfunded), asset: descriptor(changed) }), null);
  } else assert.equal(await lookup({ ...backup(payment(44n)), assets: fungibles(44n) }), null);
  assert.equal(await lookup(original, operation, other.toString()), null);
  assert.equal(await lookup(original, { ...operation, txId: original.noteId, txExpiresAt: expected.block }), null);
  assert.equal(scan.mock.callCount(), scans);

  // Miden's bindings deserialize but do not construct Partial outputs. Replace only this output using the protocol's encoding.
  const body = Buffer.from(summary.serialize()), full = Buffer.from(note.serialize()), at = body.indexOf(full);
  const metadataEnd = 1 + 1 + 15 + 4; // version, note type, sender ID, tag
  const assetsEnd = full.indexOf(note.script().serialize(), metadataEnd);
  assert.ok(at > 0 && body[at - 1] === 0 && assetsEnd > metadataEnd);
  const reduced = TransactionSummary.deserialize(Buffer.concat([body.subarray(0, at - 1), Buffer.of(1), full.subarray(0, metadataEnd),
    note.recipient().digest().serialize(), full.subarray(metadataEnd, assetsEnd), Buffer.of(0), body.subarray(at + full.length)]));
  assert.equal(reduced.toCommitment().toHex(), operation.proposalId);
  assert.equal(reduced.outputNotes().notes().find(output => output.id().toString() === original.noteId)!.intoFull(), undefined);
  if ('asset' in original) assert.throws(() => verifyPrivateNonFungibleOutput(reduced, note, accountId, original.asset, native.toString()), /full private output/i);
  stored.mock.mockImplementationOnce(async () => ({ ...delta, deltaPayload: { ...delta.deltaPayload, txSummary: { data: Buffer.from(reduced.serialize()).toString('base64') } } }));
  assert.deepEqual(await lookup(original), expected);
}
