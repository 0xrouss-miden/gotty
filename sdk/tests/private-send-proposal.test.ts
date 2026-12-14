import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  AccountId, AdviceMap, AuthSecretKey, FaucetType, Felt, FeltArray, MidenClient, NoteFile, Poseidon2, TransactionRequest, TransactionSummary, Word,
} from '@miden-sdk/miden-sdk';
import { GuardianHttpClient } from '@openzeppelin/guardian-client';
import {
  buildConsumeNotesTransactionRequestFromNotes, createMultisigAccount, EcdsaSigner, executeForSummaryAtTip, MultisigClient,
} from '@openzeppelin/miden-multisig-client';
import {
  buildPrivateFungibleSendProposal, copyPrivateFungibleSendFile, restorePrivateFungibleSendProposal,
} from '../src/miden/payments/fungible-send.ts';
import {
  buildPrivateNonFungibleSendProposal, copyPrivateNonFungibleSendFile, normalizeNonFungibleSendAsset, restorePrivateNonFungibleSendProposal,
} from '../src/miden/payments/non-fungible-send.ts';
import { inspectPrivateFungibleClaim, inspectPrivateNonFungibleClaim } from '../src/miden/notes/private.ts';
import { mintNonFungibleFixture } from './helpers/non-fungible-funding.ts';

test('fresh sender devices fund private P2IDs from the original backups', async t => {
  // Guardian 0.20 frees the summary's block word in browser WASM; Node's native words are GC-owned.
  if (!Word.prototype.free) {
    Object.defineProperty(Word.prototype, 'free', { value() {}, configurable: true });
    t.after(() => { Reflect.deleteProperty(Word.prototype, 'free'); });
  }
  const chain = await MidenClient.createMock();
  t.after(() => chain[Symbol.asyncDispose]());
  async function mine(client: MidenClient) { await client.proveBlock(); await client.syncChain(); }
  await chain.syncChain();
  const owner = AuthSecretKey.ecdsaWithRNG(), guardian = AuthSecretKey.ecdsaWithRNG();
  const { account } = await createMultisigAccount(chain, { threshold: 1, signerCommitments: [owner.publicKey().toCommitment().toHex()],
    guardianCommitment: guardian.publicKey().toCommitment().toHex(), signatureScheme: 'ecdsa', storageMode: 'private' });
  const maker = account.id(), accountId = maker.toString(), target = (await chain.accounts.create()).id().toString();
  function approvals(hash: Word) {
    const advice = new AdviceMap();
    for (const key of [owner, guardian]) {
      const index = Poseidon2.hashElements(new FeltArray([...key.publicKey().toCommitment().toFelts(), ...hash.toFelts()]));
      advice.insert(index, new FeltArray(key.sign(hash).toPreparedSignature(hash)));
    }
    return advice;
  }
  const large = 9_007_199_254_740_993n;
  const faucet = { type: FaucetType.FungibleFaucet, symbol: 'SAME', decimals: 0, maxSupply: large + 20n } as const;
  const first = (await chain.accounts.create(faucet)).id(), second = (await chain.accounts.create(faucet)).id();
  await chain.transactions.mint({ account: first, to: maker, amount: large + 10n, type: 'private' });
  await chain.transactions.mint({ account: second, to: maker, amount: 27n, type: 'private' });
  const { asset: minted } = await mintNonFungibleFixture(chain, maker);
  await mine(chain);
  const deposits = await chain.notes.listAvailable({ account: maker });
  const deposit = await buildConsumeNotesTransactionRequestFromNotes(chain, deposits.map(row => row.toNote()), { accountId, approvalExpirationDelta: 32 });
  const depositSummary = await executeForSummaryAtTip(chain, accountId, deposit.request);
  await chain.transactions.submit(maker, deposit.request.extendAdviceMap(approvals(depositSummary.toCommitment())));
  await mine(chain);
  const local = (await chain.accounts.get(maker))!, nonce = Number(local.nonce().asInt()) + 1, base = local.to_commitment().toHex();
  const endpoints = { guardianEndpoint: 'https://guardian.invalid', midenRpcEndpoint: 'https://rpc.invalid' };
  const time = new Date(0).toISOString();
  t.mock.method(GuardianHttpClient.prototype, 'getState', async () => ({ accountId, commitment: base,
    stateJson: { data: Buffer.from(local.serialize()).toString('base64') }, createdAt: time, updatedAt: time }));
  const multisig = await new MultisigClient(chain, endpoints).load(accountId, new EcdsaSigner(owner));
  const native = (await chain.feeFaucetId()).toString();
  async function freshDevice() {
    await mine(chain);
    const peer = await MidenClient.createMock({ serializedMockChain: Uint8Array.from(await chain.serializeMockChain()) });
    t.after(() => peer[Symbol.asyncDispose]());
    await peer.syncChain();
    await peer.accounts.import({ file: await chain.accounts.export(maker) });
    const peerAccount = (await peer.accounts.get(maker))!;
    const peerMultisig = await new MultisigClient(peer, endpoints).load(accountId, new EcdsaSigner(owner));
    return { peer, peerAccount, peerMultisig };
  }

  await t.test('two fungible issuers retain their exact amounts and committed order', async () => {
    const assets = [{ faucetId: first.toString(), amount: large }, { faucetId: second.toString(), amount: 27n }];
    const build = (terms = assets) => buildPrivateFungibleSendProposal(chain, multisig, local, nonce, target, terms, native);
    await assert.rejects(build([{ ...assets[0], amount: large + 11n }]), /Insufficient funds/);
    const scalar = await build([assets[1]]);
    assert.deepEqual(inspectPrivateFungibleClaim(scalar.file.bytes, scalar.file.noteId, target, [assets[1]]).assets, [assets[1]]);
    const { draft, file, fee, boundBlock, expiresAt } = await build();
    assert.equal(fee, 0n); // MockChain's native fee schedule.
    assert.equal(expiresAt, boundBlock + 32);
    assert.equal(draft.published, false);
    assert.equal(draft.metadata.proposalType, 'private_fungible_send');
    assert.equal(draft.baseCommitment, base);
    assert.deepEqual(inspectPrivateFungibleClaim(file.bytes, file.noteId, target, assets).assets, assets);
    const saved = NoteFile.deserialize(file.bytes);
    assert.equal(saved.afterBlockNum(), boundBlock);
    assert.throws(() => copyPrivateFungibleSendFile({ ...file, assets: [...assets].reverse() }));
    assert.throws(() => copyPrivateFungibleSendFile({ ...file, senderId: target }));
    // Every accepted funding backup must also be usable to prove the funding receipt.
    for (const extra of [{ amount: 1n }, { faucetId: native }]) {
      const mixed = { ...file, ...extra };
      assert.throws(() => copyPrivateFungibleSendFile(mixed));
    }
    const alteredHint = NoteFile.fromExpectedNote(saved.noteDetails()!, saved.noteTag()!, boundBlock + 1).serialize();

    assert.throws(() => copyPrivateFungibleSendFile({ ...file, bytes: Uint8Array.from(alteredHint) }, boundBlock));
    const { peer, peerAccount, peerMultisig } = await freshDevice();
    const restore = (backup = file, wire = draft.proposal.txSummary) =>
      restorePrivateFungibleSendProposal(peer, peerMultisig, peerAccount, nonce, backup, wire, native);
    await assert.rejects(restore({ ...file, bytes: Uint8Array.from(alteredHint) }));
    const differentPayment = await build();
    assert.notEqual(differentPayment.file.noteId, file.noteId);
    await assert.rejects(restore(file, differentPayment.draft.proposal.txSummary));
    const exported = { ...file, bytes: Uint8Array.from(file.bytes) };
    const rebuilding = restore(exported);
    exported.bytes.fill(0);
    const recovered = await rebuilding;
    assert.deepEqual(recovered.file.bytes, file.bytes);
    assert.equal(recovered.draft.proposal.txSummary, draft.proposal.txSummary);
    const hash = TransactionSummary.deserialize(Buffer.from(draft.proposal.txSummary, 'base64')).toCommitment();
    assert.equal(hash.toHex(), file.proposalId);
    const request = TransactionRequest.deserialize(recovered.requestBytes);
    assert.equal((await executeForSummaryAtTip(peer, accountId, request)).toCommitment().toHex(), file.proposalId);
    const issued = await peer.transactions.submit(maker, request.extendAdviceMap(approvals(hash)));
    await mine(peer);
    assert.deepEqual(issued.result.executedTransaction().userOutputNotes().map(output => output.id().toString()), [file.noteId]);
    assert.equal(await peer.accounts.getBalance(maker, first), 10n);
    assert.equal(await peer.accounts.getBalance(maker, second), 0n);
  });

  await t.test('a funded NFA reaches its recipient with the signatures made before sender recovery', async () => {
    const issuer = minted.faucetId(), key = minted.vaultKey(), value = minted.intoWord();
    const asset = { issuerId: issuer.toString(), vaultKey: key.toHex(), value: value.toHex() };
    const changed = value.toU64s();
    changed[3]++;
    const different = { ...asset, value: new Word(changed).toHex() };
    const build = (selection = asset) => buildPrivateNonFungibleSendProposal(chain, multisig, local, nonce, target, selection, native);
    await assert.rejects(build(different), /vault does not hold/);
    const callback = AccountId.fromPrefixSuffix(new Felt(issuer.prefix().asInt() | (1n << 5n)), issuer.suffix());
    const callbackKey = key.toU64s();
    callbackKey[3] = callback.prefix().asInt();
    assert.throws(() => normalizeNonFungibleSendAsset({ ...asset, issuerId: callback.toString(), vaultKey: new Word(callbackKey).toHex() }), /callback/);
    assert.throws(() => normalizeNonFungibleSendAsset({ ...asset, issuerId: second.toString() }), /issuer/);

    const selection = { ...asset };
    const building = build(selection);
    selection.value = different.value;
    const { draft, file, fee, boundBlock, expiresAt } = await building;
    assert.equal(draft.metadata.proposalType, 'private_non_fungible_send');
    assert.equal(fee, 0n);
    assert.equal(expiresAt, boundBlock + 32);
    assert.deepEqual(inspectPrivateNonFungibleClaim(file.bytes, file.noteId, target, asset).asset, asset);
    assert.throws(() => copyPrivateNonFungibleSendFile({ ...file, asset: different }, boundBlock), /differs/);
    assert.throws(() => copyPrivateNonFungibleSendFile(file, boundBlock + 1));
    const originalApproval = approvals(TransactionSummary.deserialize(Buffer.from(draft.proposal.txSummary, 'base64')).toCommitment());

    const { peer, peerAccount, peerMultisig } = await freshDevice();
    const restore = (backup = file, wire = draft.proposal.txSummary, nextNonce = nonce) =>
      restorePrivateNonFungibleSendProposal(peer, peerMultisig, peerAccount, nextNonce, backup, wire, native);
    const signers = peerMultisig.signers;
    try {
      for (const stale of [[...signers, { commitment: guardian.publicKey().toCommitment().toHex(), scheme: 'ecdsa' as const }],
        [{ ...signers[0], scheme: 'falcon' as const }]]) {
        peerMultisig.signers = stale;
        await assert.rejects(restore(), /requires one EVM approver/);
      }
    } finally { peerMultisig.signers = signers; }
    const another = await build();
    await assert.rejects(restore(file, another.draft.proposal.txSummary), /must match/);
    await assert.rejects(restore(file, draft.proposal.txSummary, nonce + 1), /next nonce/);
    const mutable = { ...file, bytes: file.bytes.slice(), asset: { ...asset } };
    const rebuilding = restore(mutable);
    mutable.bytes.fill(0);
    mutable.asset.value = different.value;
    const recovered = await rebuilding;
    assert.equal(recovered.draft.proposal.txSummary, draft.proposal.txSummary);
    assert.deepEqual(recovered.file.bytes, file.bytes);
    const request = TransactionRequest.deserialize(recovered.requestBytes);
    const issued = await peer.transactions.submit(maker, request.extendAdviceMap(originalApproval));
    await mine(peer);
    assert.deepEqual(issued.result.executedTransaction().userOutputNotes().map(note => note.id().toString()), [file.noteId]);
    assert.equal((await peer.accounts.get(maker))!.vault().nonFungibleAssets().length, 0);
    assert.equal(await peer.accounts.getBalance(maker, first), large + 10n);

    const recipient = await MidenClient.createMock({ serializedMockChain: Uint8Array.from(await peer.serializeMockChain()) });
    t.after(() => recipient[Symbol.asyncDispose]());
    await recipient.syncChain();
    await recipient.accounts.import({ file: await chain.accounts.export(target) });
    await recipient.notes.import(NoteFile.deserialize(file.bytes));
    await recipient.syncChain();
    const received = (await recipient.notes.get(file.noteId))!;
    assert.ok(received.isAuthenticated());
    await recipient.transactions.consume({ account: target, notes: [received.toNote()] });
    await mine(recipient);
    const [held] = (await recipient.accounts.get(target))!.vault().nonFungibleAssets();
    assert.deepEqual({ issuerId: held.faucetId().toString(), vaultKey: held.vaultKey().toHex(), value: held.intoWord().toHex() }, asset);

    // The original fork still holds the piece and nonce. Only the signed approval window expires.
    while (await chain.getSyncHeight() < expiresAt) await mine(chain);
    await assert.rejects(restorePrivateNonFungibleSendProposal(chain, multisig, local, nonce, file, draft.proposal.txSummary, native), /approval window/);
  });
});
