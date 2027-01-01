import { mockDeployment, mockUndeployed } from './helpers/network.ts';
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import {
  AdviceMap, AuthSecretKey, Endpoint, FaucetType, Felt, FeltArray, FetchedNote, FungibleAsset, InputNote, MidenClient, Note, NoteArray,
  NoteAssets, NoteDetails, NoteFile, NoteInclusionProof, NoteMetadata, NoteRecipient, NoteScript, NoteStorage, NoteTag, NoteType, Poseidon2,
  RpcClient, VaultAsset, Word, type AccountId, type TransactionRequest,
} from '@miden-sdk/miden-sdk';
import { GuardianHttpClient, SESSION_REQUEST_VERSION, type DeltaObject, type DeltaProposalRequest,
  type ExecutionDelta } from '@openzeppelin/guardian-client';
import { buildConsumeNotesTransactionRequestFromNotes, createMultisigAccount, EcdsaSigner, executeForSummaryAtTip,
  MultisigClient } from '@openzeppelin/miden-multisig-client';
import { getPrivateNoteInbox } from '@gotty/miden';
import { MidenPilotWallet } from '@gotty/miden/miden';
import { OperationRecovery } from '../src/miden/operation-recovery/lookup.ts';
import { withNativeHandles } from '../src/miden/native-handles.ts';
import { readPrivateTarget, verifyPrivateNonFungibleOutput } from '../src/miden/transactions/private-output.ts';
import { privateNoteFile } from '../src/miden/operation-recovery/private-note.ts';
import { privateSendReceipt, readPrivateSendFile } from '../src/miden/operation-recovery/private-receipt.ts';
import type { PrivateFungibleNoteFile, PrivateNonFungibleNoteFile } from '../src/miden/notes/types.ts';
import type { OperationHandle } from '../src/miden/operation-recovery/types.ts';
import { mintNonFungibleFixture } from './helpers/non-fungible-funding.ts';
import { withPartialOutput } from './helpers/partial-output.ts';
import { supportNativeSummary, useLocalProver } from './helpers/native-execution.ts';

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
  const receiverKey = AuthSecretKey.ecdsaWithRNG();
  const { account: receiver } = await createMultisigAccount(chain, { threshold: 1, signerCommitments: [receiverKey.publicKey().toCommitment().toHex()],
    guardianCommitment, signatureScheme: 'ecdsa', storageMode: 'private' });
  const payer = account.id(), target = receiver.id();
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
  const descriptor = (asset: Pick<VaultAsset, 'faucetId' | 'vaultKey' | 'intoWord'>) =>
    ({ issuerId: asset.faucetId().toString(), vaultKey: asset.vaultKey().toHex(), value: asset.intoWord().toHex() });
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
  const rebuild = (id = original.noteId) => privateNoteFile(guardian, accountId, operation.nonce, id);
  assert.deepEqual(await rebuild(), original);
  await t.test(`Note Transport delivers a ${kind} payment to a fresh session for independent claim review`, async t => {
    t.mock.method(globalThis, 'fetch', () => assert.fail('The fixture must use the local chain and service doubles only'));
    const fetched = () => [new FetchedNote(note.id(), metadata, inclusion)];
    t.mock.method(rpc, 'getNotesById', async () => fetched());
    const unused = () => assert.fail('Delivery cannot execute a transaction');
    const delivery = new OperationRecovery({
      network: 'testnet', accountId, guardianCommitment, tokenId: native.toString(), guardian, rpc, notes: chain.notes, signal: new AbortController().signal,
      read: action => action(), check() {}, transactions: { status: unused, privateReceipt: unused },
    });
    await t.test('a sender does not record a final claim from an impossible consumption height', async t => {
      const read = () => delivery.isPrivateNoteClaimed({ nonce: operation.nonce, noteId: original.noteId });
      const spent = t.mock.method(rpc, 'getNullifierCommitHeight', async (): Promise<number | undefined> => undefined);
      assert.equal(await read(), false);
      assert.ok(operation.scanFrom < included.blockNum());
      for (const height of [operation.scanFrom - 1, operation.scanFrom, 0x1_0000_0000, NaN]) {
        spent.mock.mockImplementationOnce(async () => height);
        await assert.rejects(read(), /invalid.*consumption block/i);
      }
      spent.mock.mockImplementationOnce(async () => included.blockNum() + 1);
      await assert.rejects(read(), /invalid.*consumption block/i);
      spent.mock.mockImplementationOnce(async () => included.blockNum());
      assert.equal(await read(), true);
    });
    assert.ok(await delivery.deliverPrivateNote({ nonce: operation.nonce, noteId: original.noteId }));
    const device = await MidenClient.createMock({ serializedMockChain: Uint8Array.from(await chain.serializeMockChain()),
      serializedNoteTransport: await chain.serializeMockNoteTransportNode() });
    await device.syncChain();
    await device.accounts.import({ file: await chain.accounts.export(target) });
    assert.equal(await device.notes.get(original.noteId), null);
    const state = { accountId: recipientId, commitment: receiver.to_commitment().toHex(),
      stateJson: { data: Buffer.from(receiver.serialize()).toString('base64') }, createdAt: '', updatedAt: '' };
    const api = GuardianHttpClient.prototype;
    t.mock.method(api, 'getStatus', async () => ({ status: 'ok', environment: 'testnet', version: '0.22.0',
      sessions: { requestAuthVersion: SESSION_REQUEST_VERSION } }));
    t.mock.method(api, 'lookupAccountByKeyCommitment', async () => ({ accounts: [{ accountId: recipientId }] }));
    t.mock.method(api, 'getState', async () => state);
    t.mock.method(api, 'getStateTail', async () => ({ state, queue: [], acceptsSubmissions: true }));
    t.mock.method(api, 'getCanonicalNonce', async () => ({ accountId: recipientId, nonce: Number(receiver.nonce().asInt()), commitment: state.commitment }));
    t.mock.method(api, 'getDeltaHistory', async () => ({ entries: [] }));
    t.mock.method(api, 'getDeltaProposals', async () => []);
    t.mock.method(MultisigClient.prototype, 'startSession', async () => ({
      storeId: `${guardianCommitment}:${signer.commitment}`.toLowerCase(),
    }));
    t.mock.method(MultisigClient.prototype, 'endSession', async () => true);
    t.mock.method(MidenClient, 'create', async () => device);
    t.mock.method(RpcClient.prototype, 'syncNotes', async () => ({ notes: () => [] }));
    t.mock.method(RpcClient.prototype, 'getBlockHeaderByNumber', async () => included);
    t.mock.method(RpcClient.prototype, 'getNullifierCommitHeight', async () => undefined);
    const byId = t.mock.method(RpcClient.prototype, 'getNotesById', async () => fetched());
    mockDeployment(t, device);
    mockUndeployed(t);
    t.mock.method(api, 'getPubkey', async () => ({ commitment: guardianCommitment, pubkey: new EcdsaSigner(guardianKey).publicKey }));
    const network = { guardianCommitment, guardianUrl: 'https://guardian.invalid', rpcUrl: 'https://rpc.invalid',
      proverUrl: 'https://prover.invalid', tokenId: (await chain.feeFaucetId()).toString() };
    const signer = new EcdsaSigner(receiverKey);
    const session = await MidenPilotWallet.open(network, signer, () => {});
    t.after(() => session.close());
    const sync = t.mock.method(device, 'sync');
    await assert.rejects(getPrivateNoteInbox(session, { signal: AbortSignal.abort() }), { name: 'AbortError' });
    assert.equal(sync.mock.callCount(), 0);
    const dismiss = new AbortController();
    const pending = getPrivateNoteInbox(session, { signal: dismiss.signal });
    dismiss.abort();
    await assert.rejects(pending, { name: 'AbortError' });
    assert.equal(sync.mock.callCount(), 0);
    const [item] = await getPrivateNoteInbox(session);
    assert.deepEqual(item, { kind, noteId: original.noteId, senderId: accountId, recipientId, noteBytes: Uint8Array.from(note.serialize()),
      ...('asset' in original ? { asset: original.asset } : { assets: original.assets }) });
    item.noteBytes.fill(0);
    const [entry] = await getPrivateNoteInbox(session);
    assert.deepEqual(entry.noteBytes, Uint8Array.from(note.serialize()));
    assert.equal(sync.mock.callCount(), 2);
    assert.equal(byId.mock.callCount(), 0);
    const snapshot = await session.refresh();
    assert.deepEqual(snapshot.notes, []);
    assert.equal('noteBytes' in snapshot, false);
    const claim = { noteId: entry.noteId, noteBytes: entry.noteBytes, confirmDisclosure: () => true };
    const review = 'asset' in original
      ? await session.preparePrivateNonFungibleClaim({ ...claim, expectedAsset: original.asset })
      : await session.preparePrivateFungibleClaim({ ...claim, expectedAssets: original.assets });
    assert.equal(byId.mock.callCount(), 1);
    assert.deepEqual([review.noteId, review.recipientId, review.senderId], [entry.noteId, recipientId, accountId]);
    assert.deepEqual('asset' in review ? review.asset : review.assets, 'asset' in original ? original.asset : original.assets);
    const ack = new EcdsaSigner(guardianKey);
    const timestamp = new Date().toISOString();
    let published: DeltaObject;
    t.mock.method(api, 'pushDeltaProposal', async ({ accountId, nonce, deltaPayload }: DeltaProposalRequest) => {
      published = { accountId, nonce, deltaPayload, prevCommitment: state.commitment,
        status: { status: 'pending', timestamp, proposerId: signer.commitment,
          cosignerSigs: deltaPayload.signatures.map(signature => ({ ...signature, timestamp })) } };
      return { commitment: review.id, delta: published };
    });
    t.mock.method(api, 'getDeltaProposal', async () => published);
    t.mock.method(api, 'pushDelta', async (delta: ExecutionDelta) => ({
      accountId: recipientId, nonce: delta.nonce, ackScheme: 'ecdsa', ackPubkey: ack.publicKey, ackSig: await ack.signCommitment(review.id),
    }));
    supportNativeSummary(t);
    useLocalProver(t, device);
    await session.authorize(review.id);
    await device.proveBlock();
    await device.syncChain();
    assert.ok((await device.notes.get(entry.noteId))?.isConsumed());
    assert.deepEqual(await getPrivateNoteInbox(session), []);
    if ('asset' in original) {
      const vault = (await device.accounts.get(target))!.vault();
      assert.deepEqual(vault.nonFungibleAssets().map(descriptor), [original.asset]);
    } else {
      for (const { faucetId, amount } of original.assets) assert.equal(await device.accounts.getBalance(target, faucetId), amount);
    }
    await session.close();
    await assert.rejects(getPrivateNoteInbox(session));
  });
  await assert.rejects(rebuild(fee.id().toString()), /not a private payment/i);
  const anotherScript = new NoteRecipient(note.recipient().serialNum(), NoteScript.p2ide(), note.recipient().storage());
  assert.throws(() => withNativeHandles(own => readPrivateTarget(new Note(note.assets(), note.metadata(), anotherScript), own)), /standard P2ID/i);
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

  const reduced = withPartialOutput(summary, note);
  if ('asset' in original) assert.throws(() => verifyPrivateNonFungibleOutput(reduced, note, accountId, original.asset, native.toString()), /full private output/i);
  stored.mock.mockImplementation(async () => ({ ...delta, deltaPayload: { ...delta.deltaPayload, txSummary: { data: Buffer.from(reduced.serialize()).toString('base64') } } }));
  assert.deepEqual(await lookup(original), expected);
  await assert.rejects(rebuild(), /only a commitment/i);
}
