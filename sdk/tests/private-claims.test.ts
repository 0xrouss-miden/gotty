import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  AccountId, Felt, FeltArray, FetchedNote, MidenClient, Note, NoteAssets, NoteDetails, NoteFile, NoteId, NoteMetadata, NoteRecipient,
  NoteScript, NoteStorage, NoteTag, NoteType, RpcClient, VaultAsset, Word,
} from '@miden-sdk/miden-sdk';
import { Multisig } from '@openzeppelin/miden-multisig-client';
import { GuardianHttpClient, GuardianHttpError, type DeltaObject } from '@openzeppelin/guardian-client';
import { PrivateClaimUnavailableError } from '@gotty/miden';
import { MidenPilotWallet } from '@gotty/miden/miden';
import { createGuardianFixture } from './helpers/guardian-fixture.ts';

test('a recovered session scopes private reads and publishes only authorized reviews', async t => {
  const {
    account, accountFile, accountId, approvals, chain, drafts, full, guardianApi, header, maker, network, noteId,
    offeredToken, openDevice, otherDraft, otherFetched, otherNote, otherProof, previous, rpcNote, secondId, session,
    signer,
  } = await createGuardianFixture(t);
  const changedDisclosure = () => assert.fail('The claim switched disclosure methods');

  for (const boundary of ['disclosure', 'offer lookup', 'offer block', 'account preflight', 'proposal listing', 'preview height', 'local preview'] as const) {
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
      const block = t.mock.method(RpcClient.prototype, 'getBlockHeaderByNumber', async () => { await pause('offer block'); return header; });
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
      const readBlock = boundary !== 'disclosure' && boundary !== 'offer lookup';
      assert.equal(block.mock.callCount(), readBlock ? 1 : 0);
      assert.equal(list.mock.callCount(), boundary === 'proposal listing' ? 1 : 0);
      assert.equal(exported.mock.callCount(), 0);
      assert.equal(executed.mock.callCount(), boundary === 'local preview' ? 1 : 0);
      assert.equal(Boolean(await local.notes.get(noteId)), readBlock && boundary !== 'offer block');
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
    const lookup = t.mock.method(RpcClient.prototype, 'getNotesById', async (ids: NoteId[]): Promise<FetchedNote[]> => {
      assert.deepEqual(ids.map(id => id.toString()), [input.noteId]);
      return [];
    });
    const signs = approvals.mock.callCount();
    let prompts = 0;
    const options = { ...input, expectedAsset, confirmDisclosure() {
      assert.equal(this, options);
      prompts++;
      return true;
    } };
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
    const pending = session.preparePrivateNonFungibleClaim(options);
    options.confirmDisclosure = changedDisclosure;
    await assert.rejects(pending, (error: unknown) =>
      error instanceof PrivateClaimUnavailableError && error.reason === 'awaiting-inclusion' && error.noteId === input.noteId);
    assert.equal(prompts, 1);
    assert.equal(lookup.mock.callCount(), 1);
    const block = t.mock.method(RpcClient.prototype, 'getBlockHeaderByNumber');
    const prepare = () => session.preparePrivateNonFungibleClaim({ ...input, expectedAsset, confirmDisclosure: () => true });
    lookup.mock.mockImplementationOnce(async () => [new FetchedNote(otherNote.id(), metadata, otherProof)]);
    await assert.rejects(prepare(), /does not match/i);
    const row = () => new FetchedNote(NoteId.fromHex(input.noteId), metadata, otherProof);
    lookup.mock.mockImplementationOnce(async () => [row(), row()]);
    await assert.rejects(prepare(), /multiple notes/i);
    assert.equal(block.mock.callCount(), 0);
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
    const claim = {
      ...options, ...credit, noteBytes: Uint8Array.from(bytes), calls: 0,
      confirmDisclosure() { this.calls++; return true; },
    };
    const preparing = scalarWallet.preparePrivateClaim(claim);
    claim.confirmDisclosure = changedDisclosure;
    claim.noteBytes.fill(0);
    const scalar = await preparing;
    assert.equal(claim.calls, 1);
    assert.equal(scalar.id, otherDraft.id);
    scalarWallet.cancelReview(scalar.id);

    const wallet = await openWallet();
    let confirmations = 0;
    const prepare = () => {
      const bundle = {
        ...options, expectedAssets: [credit],
        confirmDisclosure() { assert.equal(this, bundle); confirmations++; return true; },
      };
      const pending = wallet.preparePrivateFungibleClaim(bundle);
      bundle.confirmDisclosure = changedDisclosure;
      return pending;
    };
    listed = directed = canonical;
    const bundled = await prepare();
    assert.equal(confirmations, 1);
    assert.equal(bundled.id, scalar.id);
    assert.deepEqual(bundled.assets, [credit]);
    wallet.cancelReview(bundled.id);
    // The SDK now has the genuine v2 metadata cached. A later inconsistent response cannot borrow its approval.
    const hydrate = t.mock.method(Multisig.prototype, 'importProposal');
    const invalidMetadata = /authenticated private note in Guardian v2 format/i;
    for (const mismatch of [legacy, fileInsteadOfNote]) {
      listed = directed = mismatch;
      const before = get.mock.callCount();
      await assert.rejects(prepare(), invalidMetadata);
      assert.equal(get.mock.callCount(), before, 'a mismatched listing must not fetch the proposal');
      listed = canonical;
      await assert.rejects(prepare(), invalidMetadata);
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
    await assert.rejects(prepare(), invalidMetadata);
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
});
