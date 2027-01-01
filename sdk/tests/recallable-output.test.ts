import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  Address, AdviceMap, AuthSecretKey, Endpoint, FeltArray, FetchedNote, FungibleAsset, MidenClient, NoteFile,
  NoteInclusionProof, NoteType, Poseidon2, RpcClient, TransactionSummary, Word, type AccountId, type NoteId, type TransactionRequest,
} from '@miden-sdk/miden-sdk';
import { GuardianHttpClient, type DeltaObject } from '@openzeppelin/guardian-client';
import { buildConsumeNotesTransactionRequestFromNotes, buildP2idTransactionRequest, createMultisigAccount,
  executeForSummaryAtTip } from '@openzeppelin/miden-multisig-client';
import { midenTestnet } from '../src/index.ts';
import { readRecallableFunding } from '../src/miden/operation-recovery/recallable-output.ts';
import type { OperationHandle } from '../src/miden/operation-recovery/types.ts';
import { prepareRecall } from '../src/miden/payments/recall.ts';
import type { Preparation } from '../src/miden/proposals/preparation.ts';
import { mintCallbackFungible } from './helpers/callback-fungible-funding.ts';

test('a fresh payer recovers one publicly funded P2IDE and its authenticated input from the original handle', async t => {
  const chain = await MidenClient.createMock();
  t.after(() => chain[Symbol.asyncDispose]());
  const mine = async () => { await chain.proveBlock(); await chain.syncChain(); };
  await chain.syncChain();
  const owner = AuthSecretKey.ecdsaWithRNG(), guardianKey = AuthSecretKey.ecdsaWithRNG();
  const guardianCommitment = guardianKey.publicKey().toCommitment().toHex();
  const { account } = await createMultisigAccount(chain, { threshold: 1, signerCommitments: [owner.publicKey().toCommitment().toHex()],
    guardianCommitment, signatureScheme: 'ecdsa', storageMode: 'private' });
  const payer = account.id(), senderId = payer.toString(), target = (await chain.accounts.create()).id();
  const faucet = await mintCallbackFungible(chain, payer, 99n);
  async function submit(request: TransactionRequest) {
    const summary = await executeForSummaryAtTip(chain, senderId, request), commitment = summary.toCommitment();
    const advice = new AdviceMap();
    for (const key of [owner, guardianKey]) {
      const index = Poseidon2.hashElements(new FeltArray([...key.publicKey().toCommitment().toFelts(), ...commitment.toFelts()]));
      advice.insert(index, new FeltArray(key.sign(commitment).toPreparedSignature(commitment)));
    }
    return { summary, ...await chain.transactions.submit(payer, request.extendAdviceMap(advice)) };
  }
  await mine();
  const [deposit] = await chain.notes.listAvailable({ account: payer });
  await submit((await buildConsumeNotesTransactionRequestFromNotes(chain, [deposit.toNote()], { accountId: senderId })).request);
  await mine();
  const bound = Number(await chain.getSyncHeight()), reclaimAtBlock = bound + 6, amount = 27n;
  const { request } = await buildP2idTransactionRequest(chain, senderId, target.toString(), faucet.toString(), amount,
    { noteType: NoteType.Public, reclaimHeight: reclaimAtBlock, boundBlockNum: bound, approvalExpirationDelta: 32 });
  const anchor = (await chain.transactions.captureAnchor(request)).blockHeader();
  const { summary, result, txId } = await submit(request), execution = result.executedTransaction();
  const note = summary.outputNotes().notes()[0].intoFull()!, noteId = note.id().toString();
  await mine();
  const proof = (await chain.notes.get(noteId))!.inclusionProof()!, included = (await chain.transactions.captureAnchor(request)).blockHeader();
  const block = included.blockNum(), tx = txId.toHex(), faucetId = faucet.toString();
  const handle: OperationHandle = { version: 1, network: 'testnet', accountId: senderId, guardianCommitment,
    nonce: Number(execution.finalAccountHeader().nonce().asInt()), proposalId: summary.toCommitment().toHex(), scanFrom: bound };
  const delta: DeltaObject = { accountId: senderId, nonce: handle.nonce, status: { status: 'canonical', timestamp: '' },
    prevCommitment: execution.initialAccountHeader().to_commitment().toHex(), newCommitment: execution.finalAccountHeader().to_commitment().toHex(),
    deltaPayload: { txSummary: { data: Buffer.from(summary.serialize()).toString('base64') }, signatures: [] } };
  const funding = { senderId, recipientId: target.toString(), faucetId, amount, reclaimAtBlock, noteId, txId: tx, block };

  // Only the public note and the client's own account transaction are visible to this reader.
  const guardian = new GuardianHttpClient('http://127.0.0.1:1'), rpc = new RpcClient(new Endpoint('http://127.0.0.1:1'));
  let tip = reclaimAtBlock - 1, spent: number | undefined;
  const row = t.mock.method(guardian, 'getDelta', async () => delta);
  const fetch = t.mock.method(rpc, 'getNotesById', async (ids: NoteId[]) => {
    assert.deepEqual(ids.map(id => id.toString()), [noteId]);
    return [new FetchedNote(note.id(), note.metadata(), proof, note)];
  });
  const scan = t.mock.method(rpc, 'syncTransactions', async (from: number, to: number, accounts: AccountId[]) => {
    assert.deepEqual([from, to, accounts.map(id => id.toString())], [block, block, [senderId]]);
    return [{ id: () => txId, blockNum: () => block, accountId: () => payer }];
  });
  t.mock.method(rpc, 'getBlockHeaderByNumber', async (height = tip) => {
    if (height === bound) return anchor;
    if (height === block) return included;
    return { blockNum: () => height, commitment: () => new Word(BigUint64Array.of(BigInt(height), 0n, 0n, 0n)) };
  });
  const nullifiers = t.mock.method(rpc, 'getNullifierCommitHeight', async (word: Word, from: number) => {
    assert.deepEqual([word.toHex(), from], [note.nullifier().toHex(), block]);
    return spent;
  });
  const read = (operation = handle, id = noteId, check = () => {}) => readRecallableFunding(guardian, rpc, operation, id, faucetId, check);
  assert.deepEqual(await read(), { status: 'tooEarly', ...funding, observedTip: tip });
  tip = reclaimAtBlock;
  const ready = await read({ ...handle, txId: tx, txExpiresAt: bound + 32, approvalExpiresAt: bound + 32 }, noteId.toUpperCase());
  assert.equal(ready.status, 'ready');
  if (ready.status !== 'ready') return;
  const imported = NoteFile.deserialize(ready.authenticatedNoteFile);
  assert.deepEqual([...imported.note()!.serialize()], [...note.serialize()]);
  assert.equal(imported.inclusionProof()!.location().blockNum(), block);
  assert.deepEqual(ready.input.inclusion, { block, index: proof.location().blockNoteTreeIndex() });
  assert.equal(ready.input.serializedNote, Buffer.from(note.serialize()).toString('base64'));

  await t.test('the same canonical funding remains recoverable when Guardian stores a partial output', async () => {
    // The 0.19 binding reads Partial but does not construct it. Keep its header, digest and assets in the protocol wire format.
    const bytes = Buffer.from(summary.serialize()), full = Buffer.from(note.serialize()), start = bytes.indexOf(full);
    const metadataEnd = 21, assetsEnd = full.indexOf(note.script().serialize(), metadataEnd);
    assert.ok(start > 0 && bytes[start - 1] === 0 && assetsEnd > metadataEnd);
    const partial = TransactionSummary.deserialize(Buffer.concat([bytes.subarray(0, start - 1), Buffer.of(1),
      full.subarray(0, metadataEnd), note.recipient().digest().serialize(), full.subarray(metadataEnd, assetsEnd),
      Buffer.of(0), bytes.subarray(start + full.length)]));
    assert.equal(partial.toCommitment().toHex(), handle.proposalId);
    assert.equal(partial.outputNotes().notes()[0].intoFull(), undefined);
    row.mock.mockImplementationOnce(async () => ({ ...delta, deltaPayload: {
      ...delta.deltaPayload, txSummary: { data: Buffer.from(partial.serialize()).toString('base64') },
    } }));
    const result = await read();
    assert.equal(result.status, 'ready');
    if (result.status === 'ready') assert.deepEqual(result.authenticatedNoteFile, ready.authenticatedNoteFile);
  });

  await t.test('unbound identities and replacing proposals never trigger a note or nullifier lookup', async () => {
    const previous = fetch.mock.callCount(), previousSpent = nullifiers.mock.callCount();
    const native = Address.fromBech32(midenTestnet.tokenId).accountId().toString();
    assert.notEqual(faucetId, native);
    assert.deepEqual(await readRecallableFunding(guardian, rpc, handle, noteId, native, () => {}), { status: 'unavailable' });
    assert.deepEqual(await read(handle, deposit.id()!.toString()), { status: 'unavailable' });
    assert.deepEqual(await read({ ...handle, proposalId: noteId }), { status: 'unavailable' });
    assert.deepEqual(await read({ ...handle, txId: noteId, txExpiresAt: bound + 32 }), { status: 'unavailable' });
    assert.deepEqual(await read({ ...handle, scanFrom: bound - 1 }), { status: 'unavailable' });
    assert.deepEqual(await read({ ...handle, approvalExpiresAt: bound + 1 }), { status: 'unavailable' });
    row.mock.mockImplementationOnce(async () => ({ ...delta, status: { status: 'candidate' as const, timestamp: '' } }));
    assert.deepEqual(await read(), { status: 'unavailable' });
    assert.equal(fetch.mock.callCount(), previous);
    assert.equal(nullifiers.mock.callCount(), previousSpent);
  });
  await t.test('the payer transaction, original output proof and full vault debit must agree before reading spentness', async () => {
    const previous = nullifiers.mock.callCount();
    scan.mock.mockImplementationOnce(async () => []);
    assert.deepEqual(await read(), { status: 'unavailable' });
    fetch.mock.mockImplementationOnce(async () => [new FetchedNote(note.id(), note.metadata(), NoteInclusionProof.mockAtBlock(block), note)]);
    assert.deepEqual(await read(), { status: 'unavailable' });
    assert.deepEqual(await read({ ...handle, txId: tx, txExpiresAt: bound }), { status: 'unavailable' });

    // A different signed vault debit can share the same note and the same stored account transition.
    const bytes = Buffer.from(summary.serialize()), encodedDelta = Buffer.from(summary.accountDelta().vault().serialize());
    const before = new FungibleAsset(faucet, amount).intoWord().serialize(), after = new FungibleAsset(faucet, amount + 1n).intoWord().serialize();
    const deltaOffset = bytes.indexOf(encodedDelta), amountOffset = encodedDelta.indexOf(before);
    assert.ok(deltaOffset >= 0 && amountOffset >= 0);
    bytes.set(after, deltaOffset + amountOffset);
    const different = TransactionSummary.deserialize(bytes);
    row.mock.mockImplementationOnce(async () => ({ ...delta, deltaPayload: { ...delta.deltaPayload, txSummary: { data: bytes.toString('base64') } } }));
    assert.deepEqual(await read({ ...handle, proposalId: different.toCommitment().toHex() }), { status: 'unavailable' });
    assert.equal(nullifiers.mock.callCount(), previous);
  });
  await t.test('a session ending during the public note read prevents any nullifier check', async () => {
    const previous = nullifiers.mock.callCount(), controller = new AbortController();
    fetch.mock.mockImplementationOnce(async () => {
      controller.abort(new Error('The owner session ended.'));
      return [new FetchedNote(note.id(), note.metadata(), proof, note)];
    });
    await assert.rejects(read(handle, noteId, () => controller.signal.throwIfAborted()), /owner session ended/);
    assert.equal(nullifiers.mock.callCount(), previous);
  });

  while (await chain.getSyncHeight() < reclaimAtBlock) await mine();
  const reclaim = await buildConsumeNotesTransactionRequestFromNotes(chain, [imported.note()!], { accountId: senderId });
  await submit(reclaim.request);
  await t.test('a pending local recovery stops before opening another review while the RPC still reports unspent', async () => {
    assert.equal((await chain.notes.get(noteId))?.isProcessing(), true);
    const io = { id: senderId, tokenId: faucetId, config: { network: 'testnet' }, guardian, rpc, client: chain, transactions: { pending: false },
      authority: { signal: new AbortController().signal }, check() {},
      accountState: { guardianCommitment, withReadyAccount: () => assert.fail('Attempted to prepare a second recovery') },
      prepareNote: (_signal: AbortSignal, prepare: () => Promise<unknown>) => prepare(),
    } as unknown as Preparation;
    await assert.rejects(prepareRecall(io, { operation: handle, noteId }), { code: 'account_busy' });
  });
  await mine();
  assert.equal((await chain.notes.get(noteId))!.isConsumed(), true);
  assert.equal(await chain.accounts.getBalance(payer, faucet), 99n);
  tip = Number(await chain.getSyncHeight());
  spent = tip;
  assert.deepEqual(await read(), { status: 'spent', ...funding, spentAtBlock: tip });
  spent = tip + 1;
  assert.deepEqual(await read(), { status: 'unavailable' });
});
