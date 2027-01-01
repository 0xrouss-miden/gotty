import { mockDeployment } from './helpers/network.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  Account, AdviceMap, AuthSecretKey, FaucetType, Felt, FeltArray, FetchedNote, FungibleAsset, InputNote,
  Address, MidenClient, NetworkId, Note, NoteArray, NoteAssets, NoteDetails, NoteFile, NoteMetadata, NoteRecipient, NoteScript,
  NoteStorage, NoteTag, NoteType, Poseidon2, RpcClient, Word, type NoteId,
} from '@miden-sdk/miden-sdk';
import { buildConsumeNotesTransactionRequestFromNotes, createMultisigAccount, EcdsaSigner, GuardianSession, MultisigClient, WebCryptoSessionKey } from '@openzeppelin/miden-multisig-client';
import { GuardianHttpClient, SESSION_REQUEST_VERSION } from '@openzeppelin/guardian-client';
import { MidenPilotWallet } from '@gotty/miden/miden';
import type { Hint } from '../src/evm/reconnect.ts';
import { authenticatePrivateClaim, inspectPrivateClaim, inspectPrivateFungibleClaim } from '../src/miden/notes/private.ts';
import { payeeScripts } from '../src/miden/account/assets.ts';
import { reviewFungibleEffects } from '../src/miden/transactions/vault-effects.ts';
import { PrivateClaimUnavailableError } from '../src/miden/errors.ts';

test('a second device authenticates and consumes one private P2ID carrying two distinct fungibles', async t => {
  const chain = await MidenClient.createMock();
  t.after(() => chain[Symbol.asyncDispose]());
  async function mine(client: MidenClient) { await client.proveBlock(); await client.syncChain(); }
  await chain.syncChain();
  const sender = (await chain.accounts.create()).id();
  const owner = AuthSecretKey.ecdsaWithRNG(), guardian = AuthSecretKey.ecdsaWithRNG();
  const { account } = await createMultisigAccount(chain, {
    threshold: 1, signerCommitments: [owner.publicKey().toCommitment().toHex()],
    guardianCommitment: guardian.publicKey().toCommitment().toHex(), signatureScheme: 'ecdsa', storageMode: 'private',
  });
  const receiver = account.id(), recipientId = receiver.toString();
  const amounts = [9_007_199_254_740_993n, 37n];
  const assets: FungibleAsset[] = [];
  for (const amount of amounts) {
    const faucet = (await chain.accounts.create({
      type: FaucetType.FungibleFaucet, symbol: 'SAME', decimals: 0, maxSupply: amounts[0] + 1n,
    })).id();
    await chain.transactions.mint({ account: faucet, to: sender, amount, type: 'private' });
    assets.push(new FungibleAsset(faucet, amount));
  }
  await mine(chain);
  const deposits = await chain.notes.listAvailable({ account: sender });
  await chain.transactions.consume({ account: sender, notes: deposits.map(row => row.id()!.toString()) });
  await mine(chain);

  const terms = assets.map((asset, index) => ({ faucetId: asset.faucetId().toString(), amount: amounts[index] }));
  const storage = new NoteStorage(new FeltArray([receiver.suffix(), receiver.prefix(), new Felt(0n), new Felt(0n)]));
  const recipient = NoteRecipient.fromScript(NoteScript.p2id(), storage);
  const metadata = new NoteMetadata(sender, NoteType.Private, NoteTag.withAccountTarget(receiver));
  const note = new Note(new NoteAssets(assets), metadata, recipient), id = note.id().toString();
  const outputs = new NoteArray();
  outputs.push(note);
  const send = (await chain.feeAwareTransactionRequestBuilder(sender)).withOwnOutputNotes(outputs).build();
  await chain.transactions.submit(sender, send);
  await mine(chain);

  const record = (await chain.notes.get(id))!, proof = record.inclusionProof()!;
  const header = (await chain.transactions.captureAnchor(send)).blockHeader();
  const inclusion = { block: header.blockNum(), index: proof.location().blockNoteTreeIndex() };
  const expectedFile = (n: Note) => Uint8Array.from(
    NoteFile.fromExpectedNote(new NoteDetails(n.assets(), n.recipient()), metadata.tag(), 0).serialize(),
  );
  const raw = Uint8Array.from(note.serialize()), expected = expectedFile(note);
  const committed = Uint8Array.from(NoteFile.fromInputNote(record.toInputNote()).serialize());
  const reversed = new Note(new NoteAssets([...assets].reverse()), metadata, recipient);
  assert.notEqual(reversed.id().toString(), id);

  const device = await MidenClient.createMock({ serializedMockChain: Uint8Array.from(await chain.serializeMockChain()) });
  t.after(() => device[Symbol.asyncDispose]());
  await device.syncChain();
  await device.accounts.import({ file: await chain.accounts.export(receiver) });
  assert.equal(await device.notes.get(id), null);
  const network = { guardianCommitment: guardian.publicKey().toCommitment().toHex(), guardianUrl: 'https://guardian.invalid', rpcUrl: 'https://rpc.invalid',
    proverUrl: 'https://prover.invalid', tokenId: (await chain.feeFaucetId()).toString() };
  const services = { ...network, network: 'testnet' as const, prover: { url: network.proverUrl, receives: 'transaction-witness' as const } };
  // The native MockChain has no public RpcClient handle. Serve its mined proof/header and its committed transaction index.
  const rpc = {
    async getNotesById(ids: NoteId[]) {
      assert.deepEqual(ids.map(value => value.toString()), [id]);
      return [new FetchedNote(note.id(), metadata, proof)];
    },
    async getBlockHeaderByNumber(height?: number | null) {
      if (height === undefined) return (await device.transactions.captureAnchor(send)).blockHeader();
      assert.equal(height, inclusion.block);
      return header;
    },
    async getNullifierCommitHeight(nullifier: Word, from: number) {
      assert.equal(nullifier.toHex(), note.nullifier().toHex());
      assert.equal(from, inclusion.block);
      const tx = (await device.transactions.list()).find(row =>
        row.transactionStatus().isCommitted() && row.inputNoteNullifiers().some(input => input.toHex() === nullifier.toHex()));
      return tx?.transactionStatus().getBlockNum();
    },
  };
  const signal = new AbortController().signal;
  const inspect = (bytes: Uint8Array) => inspectPrivateFungibleClaim(bytes, id, recipientId, [...terms].reverse());
  const authenticate = (bytes: Uint8Array) => authenticatePrivateClaim(device, rpc, services, bytes, inspect(bytes),
    disclosure => { assert.deepEqual(disclosure.assets, terms); return true; }, signal);

  for (const bytes of [raw, expected, committed]) {
    assert.deepEqual(inspect(bytes).assets, terms);
    assert.throws(() => inspectPrivateClaim(bytes, id, recipientId, terms[0].faucetId, terms[0].amount));
  }
  for (const wrong of [[terms[0]], [terms[0], terms[0]], [...terms, { faucetId: network.tokenId, amount: 1n }],
    [{ ...terms[0], amount: terms[0].amount - 1n }, terms[1]]]) {
    assert.throws(() => inspectPrivateFungibleClaim(raw, id, recipientId, wrong));
  }
  assert.throws(() => inspect(Uint8Array.from(reversed.serialize())));
  // Expected files carry no sender or NoteId; their original asset order is bound by the on-chain commitment.
  const reordered = expectedFile(reversed);
  await assert.rejects(authenticatePrivateClaim(device, rpc, services, reordered, inspect(reordered), () => true, signal), /commitment/);
  const wrongProof = Uint8Array.from(NoteFile.fromInputNote(InputNote.authenticated(note, deposits[0].inclusionProof()!)).serialize());
  await assert.rejects(authenticate(wrongProof), /inclusion proof/);
  assert.equal(await device.notes.get(id), null);
  await t.test('a spend before the authenticated funding block cannot settle this claim', async t => {
    t.mock.method(rpc, 'getNullifierCommitHeight', async () => inclusion.block - 1);
    await assert.rejects(authenticate(expected), /invalid.*consumption block/i);
    assert.equal(await device.notes.get(id), null);
  });
  await t.test('a spend above the current tip cannot settle this claim', async t => {
    t.mock.method(rpc, 'getNullifierCommitHeight', async () => inclusion.block + 1);
    await assert.rejects(authenticate(expected), /invalid.*consumption block/i);
    assert.equal(await device.notes.get(id), null);
  });
  for (const bytes of [expected, raw, committed]) {
    const verified = await authenticate(bytes);
    assert.deepEqual(verified, { noteId: id, senderId: sender.toString(), nullifier: note.nullifier().toHex(), inclusion,
      serializedNote: Buffer.from(raw).toString('base64') });
  }

  const local = (await device.notes.get(id))!.toNote();
  const options = { accountId: recipientId, approvalExpirationDelta: 32 };
  const { request, salt } = await buildConsumeNotesTransactionRequestFromNotes(device, [local], options);
  const summary = await device.transactions.preview({ operation: 'custom', account: receiver, request });
  // Guardian v2 replays the original serialized Note at the bound block with the proposal's salt.
  const replay = await buildConsumeNotesTransactionRequestFromNotes(chain, [Note.deserialize(raw)], {
    ...options, salt, boundBlockNum: header.blockNum(),
  });
  const repeated = await chain.transactions.preview({ operation: 'custom', account: receiver, request: replay.request });
  assert.equal(repeated.toCommitment().toHex(), summary.toCommitment().toHex());
  const changes = terms.map(({ faucetId, amount }) => [faucetId, amount] as const);
  const payment = { accountId: recipientId, feeFaucetId: network.tokenId, inputId: id, inclusion, changes };
  assert.equal(reviewFungibleEffects(summary, payment), 0n); // This MockChain charges zero.
  assert.throws(() => reviewFungibleEffects(summary, { ...payment, changes: changes.slice(0, 1) }));
  const commitment = summary.toCommitment(), advice = new AdviceMap();
  for (const signer of [owner, guardian]) {
    const key = Poseidon2.hashElements(new FeltArray([...signer.publicKey().toCommitment().toFelts(), ...commitment.toFelts()]));
    advice.insert(key, new FeltArray(signer.sign(commitment).toPreparedSignature(commitment)));
  }
  await device.transactions.submit(receiver, request.extendAdviceMap(advice));
  await t.test('a pending two-issuer claim is unavailable until its transaction settles', async () => {
    assert.equal((await device.notes.get(id))?.isProcessing(), true);
    await assert.rejects(authenticate(expected), { code: 'account_busy' });
  });
  await mine(device);
  for (const { faucetId, amount } of terms) assert.equal(await device.accounts.getBalance(receiver, faucetId), amount);
  assert.equal((await device.notes.get(id))!.isConsumed(), true);
  await assert.rejects(authenticate(expected), (err: unknown) =>
    err instanceof PrivateClaimUnavailableError && err.reason === 'consumed' && err.noteId === id);

  await t.test('a vault-only read follows the funded account across devices and refuses stale or queued balances', async t => {
    // Serve the two canonical private account states from this MockChain, which has no RpcClient endpoint.
    const funded = (await device.accounts.get(recipientId))!;
    let canonical = account;
    let chainCommitment = new Word(new BigUint64Array(4));
    const state = () => ({ accountId: recipientId, commitment: canonical.to_commitment().toHex(),
      createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString(),
      stateJson: { data: Buffer.from(canonical.serialize()).toString('base64') } });
    const guardianApi = GuardianHttpClient.prototype;
    t.mock.method(guardianApi, 'getStatus', async () => ({ status: 'ok', environment: 'testnet', version: '0.20.0',
      sessions: { requestAuthVersion: SESSION_REQUEST_VERSION } }));
    const fullState = t.mock.method(guardianApi, 'getState', async () => state());
    const readNonceOverHttp = guardianApi.getCanonicalNonce;
    const head = t.mock.method(guardianApi, 'getCanonicalNonce', async () => ({ accountId: recipientId, commitment: canonical.to_commitment().toHex(),
      nonce: Number(canonical.nonce().asInt()) }));
    const tail = t.mock.method(guardianApi, 'getStateTail', async () => ({ state: state(), queue: [], acceptsSubmissions: true }));
    const accountDetails = t.mock.method(RpcClient.prototype, 'getAccountDetails', async () => ({ commitment: () => chainCommitment }));
    const rpcProof = () => ({ blockNum: () => 1, accountId: () => account.id(), accountCommitment: () => chainCommitment });
    const proofs = t.mock.method(RpcClient.prototype, 'getAccountProof', async () => rpcProof());
    // Reconnection serves EVM wallets, which have no Miden key to bind.
    const signer = new EcdsaSigner(owner), guardianId = guardian.publicKey().toCommitment().toHex();
    Reflect.set(signer, 'bindAccountKey', undefined);
    mockDeployment(t, chain);
    t.mock.method(guardianApi, 'getPubkey', async () => ({ commitment: guardianId, pubkey: new EcdsaSigner(guardian).publicKey }));
    t.mock.method(MultisigClient.prototype, 'startSession', async () => ({ storeId: `${guardianId}:${signer.commitment}`.toLowerCase() }));
    t.mock.method(MultisigClient.prototype, 'endSession', async () => true);
    const listed = t.mock.method(RpcClient.prototype, 'syncNotes', async () => ({ notes: () => [] }));
    t.mock.method(MidenClient, 'create', async () => chain);
    const height = await chain.getSyncHeight(), notes = { from: 0, to: 0, open: [], scripts: payeeScripts().join() };
    const hint: Hint = { publicKey: signer.publicKey, accountId: recipientId, notes }, remembered: Hint[] = [];
    const reconnect = { hint, remember(value: Hint) { remembered.push(value); }, forget() {} };
    const wallet = await MidenPilotWallet.open(network, signer, () => {}, undefined, { reconnect } as Parameters<typeof MidenPilotWallet.open>[4]);
    assert.deepEqual(listed.mock.calls.map(({ arguments: [from, to] }) => [from, to]), [[1, height]], 'a known account reads only newer blocks');
    assert.deepEqual(remembered, [{ ...hint, notes: { ...notes, to: height } }]);
    t.after(() => wallet.close());

    const forbidden = () => { throw Error('A vault read accessed notes, a transaction or proposal history'); };
    for (const method of ['sync', 'syncChain', 'syncNoteTransport'] as const) t.mock.method(chain, method, forbidden);
    for (const method of ['get', 'listAvailable'] as const) t.mock.method(chain.notes, method, forbidden);
    for (const method of ['getDeltaHistory', 'getDeltaProposals', 'getDelta', 'pushDelta'] as const) t.mock.method(guardianApi, method, forbidden);
    accountDetails.mock.mockImplementation(() => { throw Error('A vault read performed an extra account-details RPC'); });
    const localGenesis = (await chain.accounts.get(recipientId))!.to_commitment().toHex();
    const balances = () => wallet.getFungibleBalances();
    const stored = t.mock.method(chain.accounts, 'get', chain.accounts.get);
    assert.deepEqual(await balances(), []);
    canonical = funded;
    chainCommitment = funded.to_commitment();
    const canceled = new AbortController();
    const fullReads = fullState.mock.callCount();
    head.mock.mockImplementationOnce(async () => {
      canceled.abort();
      return { accountId: recipientId, commitment: chainCommitment.toHex(), nonce: Number(funded.nonce().asInt()) };
    });
    await assert.rejects(wallet.getFungibleBalances({ signal: canceled.signal }), { name: 'AbortError' });
    // The following read starts after the canceled operation drains.
    head.mock.mockImplementationOnce(async () => {
      assert.equal(fullState.mock.callCount(), fullReads, 'the revoked grant cannot fetch the new account state');
      return { accountId: recipientId, commitment: chainCommitment.toHex(), nonce: Number(funded.nonce().asInt()) };
    });
    const expected = assets.map((asset, index) => ({
      faucetId: Address.fromAccountId(asset.faucetId(), 'BasicWallet').toBech32(NetworkId.testnet()), amount: amounts[index].toString(),
    }));
    assert.deepEqual((await balances()).sort((a, b) => a.faucetId.localeCompare(b.faucetId)), expected.sort((a, b) => a.faucetId.localeCompare(b.faucetId)));
    assert.equal(fullState.mock.callCount() - fullReads, 1, 'only the active read fetched the new account state');
    assert.equal((await chain.accounts.get(recipientId))!.to_commitment().toHex(), localGenesis, 'a balance read leaves the local account unchanged');
    stored.mock.mockImplementationOnce(async () => null);
    assert.deepEqual((await balances()).sort((a, b) => a.faucetId.localeCompare(b.faucetId)), expected);
    stored.mock.mockImplementationOnce(async () => funded);
    const previous = fullState.mock.callCount();
    canonical = account;
    await assert.rejects(balances(), { code: 'account_state_changed' });
    assert.equal(fullState.mock.callCount(), previous, 'a local state ahead of Guardian cannot be replaced by an older account');
    canonical = funded;
    // A real delegated HTTP signature which finishes after revocation cannot start a fetch.
    const grantEnded = new AbortController();
    const delegate = new GuardianSession(await WebCryptoSessionKey.generate(), new EcdsaSigner(owner).commitment,
      Math.floor(Date.now() / 1000) + 3600, 'test');
    const sign = delegate.signRequest.bind(delegate);
    const signed = t.mock.method(delegate, 'signRequest', async (...args: Parameters<typeof sign>) => {
      const signature = await sign(...args);
      grantEnded.abort();
      return signature;
    });
    head.mock.mockImplementationOnce(async function (this: GuardianHttpClient, id: string) {
      this.setSession(delegate);
      try { return await readNonceOverHttp.call(this, id); } finally { this.setSession(null); }
    });
    const http = t.mock.method(globalThis, 'fetch', async () => { throw Error('A revoked read initiated network access'); });
    await assert.rejects(wallet.getFungibleBalances({ signal: grantEnded.signal }), { name: 'AbortError' });
    // Queueing another vault read waits for the canceled SDK request to finish and release its guard.
    await balances();
    assert.equal(signed.mock.callCount(), 1);
    assert.equal(http.mock.callCount(), 0);

    const encoded = Buffer.from(funded.serialize());
    const previousKey = owner.publicKey().toCommitment().serialize();
    const offset = encoded.indexOf(previousKey);
    assert.notEqual(offset, -1);
    encoded.set(AuthSecretKey.ecdsaWithRNG().publicKey().toCommitment().serialize(), offset);
    canonical = Account.deserialize(encoded);
    assert.equal(canonical.id().toString(), recipientId);
    assert.equal(canonical.nonce().asInt(), funded.nonce().asInt());
    chainCommitment = canonical.to_commitment();
    await assert.rejects(balances(), { code: 'account_state_changed' });
    stored.mock.mockImplementationOnce(async () => funded);
    const priorReads = fullState.mock.callCount();
    await assert.rejects(balances(), { code: 'account_state_changed' });
    assert.equal(fullState.mock.callCount(), priorReads, 'equal local nonce with a different commitment is a conflict');
    canonical = funded;
    chainCommitment = funded.to_commitment();
    const queued = { nonce: Number(funded.nonce().asInt()) + 1, prevCommitment: funded.to_commitment().toHex(),
      newCommitment: account.to_commitment().toHex() };
    for (const [queue, acceptsSubmissions] of [[[], false], [[queued], true]] as const) {
      tail.mock.mockImplementationOnce(async () => ({ state: state(), queue: [...queue], acceptsSubmissions }));
      await assert.rejects(balances(), { code: 'account_busy' });
    }
    tail.mock.mockImplementationOnce(async () => ({
      state: { ...state(), commitment: account.to_commitment().toHex() }, queue: [], acceptsSubmissions: true,
    }));
    await assert.rejects(balances(), { code: 'account_state_changed' });
    chainCommitment = account.to_commitment();
    await assert.rejects(balances(), { code: 'account_state_changed' });
    chainCommitment = funded.to_commitment();

    let entered!: () => void, release!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const hold = new Promise<void>(resolve => { release = resolve; });
    proofs.mock.mockImplementationOnce(async () => { entered(); await hold; return rpcProof(); });
    const grant = new AbortController();
    const tails = tail.mock.callCount(), reading = wallet.getFungibleBalances({ signal: grant.signal });
    await started;
    grant.abort();
    await assert.rejects(reading, { name: 'AbortError' });
    const closing = wallet.close();
    let closed = false;
    void closing.then(() => { closed = true; });
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(closed, false, 'the session retains the store until the suspended read drains');
    release();
    await closing;
    assert.equal(tail.mock.callCount(), tails, 'revocation stops subsequent Guardian access');
  });
});
