import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bytesToHex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { MidenClient, Note, NoteFile, NoteMetadata, NoteType, RpcClient, Word } from '@miden-sdk/miden-sdk';
import { EcdsaSigner } from '@openzeppelin/miden-multisig-client';
import { GuardianHttpClient, GuardianHttpError, type ExecutionDelta } from '@openzeppelin/guardian-client';
import {
  connectMiden, fromTypedDataSigner, type NonFungibleAsset, type PrivateFungibleNoteFile,
  type PrivateFungibleSendDisclosure, type PrivateNonFungibleNoteFile, type PrivateNonFungibleSendDisclosure,
  type ProvingMode, type RestoreSwapOfferOptions, type SwapOfferFiles, type SwapOfferOptions,
} from '@gotty/miden';
import { mintNonFungibleFixture } from './helpers/non-fungible-funding.ts';
import type { OperationHandle } from '../src/miden/operation-recovery/types.ts';
import { createGuardianFixture } from './helpers/guardian-fixture.ts';
import { unavailableWorker, useLocalProver } from './helpers/native-execution.ts';

function statusOnlyHandles(handle: OperationHandle) {
  const missingExpiry = { ...handle };
  delete missingExpiry.approvalExpiresAt;
  return [missingExpiry, { ...handle, txId: '0x' + 'ab'.repeat(32), txExpiresAt: handle.scanFrom + 10 }];
}

test('a second device can finish only the original approved creation', async t => {
  const {
    accountFile, accountId, advance, chain, consume, controls, drafts, guardian, guardianApi, maker, network, now,
    openDevice, owner, pay, post, put, receive, session, state, taker,
  } = await createGuardianFixture(t);
  const changedDisclosure = () => assert.fail('The disclosure method changed after the call');

  await t.test('a second EVM session can execute exactly the saved maker approval after the first loses the signed POST response', async t => {
    const ownerWallet = privateKeyToAccount(bytesToHex(owner.serialize().subarray(1)));
    const ack = new EcdsaSigner(guardian);
    let spendPrompts = 0, acknowledged = false, canonical = false;
    const wallet = fromTypedDataSigner({ address: ownerWallet.address, signTypedData: async data => {
      if (data.primaryType === 'MidenTransaction') spendPrompts++;
      return ownerWallet.signTypedData(data);
    } });
    const firstDevice = await openDevice(chain, accountFile);
    const secondDevice = await openDevice(chain, accountFile);
    const factory = t.mock.method(MidenClient, 'create', async () => firstDevice);
    const handles: OperationHandle[] = [];
    unavailableWorker(t, false);
    const open = (proving: 'local' | 'remote') => connectMiden({ wallet, proving, signal: new AbortController().signal, network: { ...network, tokenId: session.tokenId },
      onOperationUpdate: handle => { handles.push(handle); } });
    const first = await open('local');
    assert.equal(first.proving, 'local');
    t.after(() => first.close());
    const initialPosts = post.mock.callCount(), initialPuts = put.mock.callCount();
    await t.test('the maker can dismiss an offer while a native preview is pending', async t => {
      const screen = new AbortController();
      const preview = firstDevice.transactions.preview.bind(firstDevice.transactions);
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      t.mock.method(firstDevice.transactions, 'preview', async (...args: Parameters<typeof preview>) => {
        screen.abort();
        await gate;
        return preview(...args);
      });
      const pending = first.prepareSwapOffer({ offer: pay, request: receive, signal: screen.signal,
        confirmDisclosure: () => true, saveOfferFiles: async () => assert.fail('Unexpected backup') });
      try { await assert.rejects(pending, { name: 'AbortError' }); }
      finally { release(); }
      t.mock.method(guardianApi, 'getDeltaHistory', async () => ({ entries: [] }));
      await first.getHistory();
      assert.deepEqual([spendPrompts, post.mock.callCount(), handles.length], [0, initialPosts, 0]);
    });
    let backup: SwapOfferFiles | undefined, canSave = false;
    let prepareConsents = 0, restoreConsents = 0;
    const prepare = () => {
      const options: SwapOfferOptions<ProvingMode> = {
        offer: pay, request: receive,
        confirmDisclosure(details) {
          assert.equal(this, options);
          assert.deepEqual(details.prover, { mode: 'local' });
          prepareConsents++;
          return true;
        },
        async saveOfferFiles(files) {
          assert.equal(this, options);
          if (!canSave) { files.offerFile.fill(0); throw new Error('Backup unavailable'); }
          backup = files;
        },
      };
      const pending = first.prepareSwapOffer(options);
      options.confirmDisclosure = changedDisclosure;
      options.saveOfferFiles = async () => assert.fail('The backup writer changed after preparation');
      return pending;
    };
    const canceled = await prepare();
    first.cancelReview(canceled.id);
    const review = await prepare();
    assert.equal(prepareConsents, 2);
    assert.notEqual(review.noteId, canceled.noteId);
    await assert.rejects(first.authorize(review.id), /backup unavailable/i);
    assert.deepEqual([spendPrompts, post.mock.callCount(), handles.length], [0, initialPosts, 0]);
    canSave = true;
    controls.loseWriteAndRead = true;
    await assert.rejects(first.authorize(review.id), { code: 'approval_publication_unknown', proposalId: review.id });
    assert.ok(backup);
    const creation = drafts.get(review.id)!;
    assert.equal(creation.deltaPayload.metadata?.proposalType, 'swap_offer');
    assert.deepEqual([handles[0], spendPrompts, post.mock.callCount()], [review.operation, 1, initialPosts + 1]);
    await first.close();
    factory.mock.mockImplementation(async () => secondDevice);
    const second = await open('remote');
    assert.equal(second.proving, 'remote');
    t.after(() => second.close());
    const delivery = {
      noteId: backup.noteId, offerFile: backup.offerFile, returnFile: backup.returnFile, calls: 0,
      confirmDisclosure() { this.calls++; return false; },
    };
    const importing = second.importSwapReturn(delivery);
    delivery.confirmDisclosure = changedDisclosure;
    await assert.rejects(importing, /permission/i);
    assert.equal(delivery.calls, 1);
    const resume = (accept = true, operation = handles[0]) => {
      const options: RestoreSwapOfferOptions<ProvingMode> = {
        operation, files: backup!,
        confirmDisclosure(details) {
          assert.equal(this, options);
          assert.deepEqual([details.offer, details.request], [pay, receive]);
          assert.deepEqual(details.prover, { url: network.proverUrl, receives: 'transaction-witness' });
          restoreConsents++;
          return accept;
        },
      };
      const pending = second.restoreSwapOffer(options);
      options.confirmDisclosure = changedDisclosure;
      return pending;
    };
    await assert.rejects(resume(false), /permission/i);
    assert.deepEqual([spendPrompts, post.mock.callCount(), handles.length], [1, initialPosts + 1, 1]);
    const previous = creation.status;
    assert.equal(previous.status, 'pending');
    t.mock.method(guardianApi, 'getDelta', async () => {
      if (canonical) return { ...creation, status: { status: 'canonical', timestamp: now } };
      if (acknowledged) return { ...creation, status: { status: 'candidate', timestamp: now } };
      throw new GuardianHttpError(404, 'Not found', JSON.stringify({ code: 'delta_not_found', message: 'No delta', meta: { retryable: false } }));
    });
    const push = t.mock.method(guardianApi, 'pushDelta', async (delta: ExecutionDelta) => {
      assert.equal(delta.deltaPayload.data, creation.deltaPayload.txSummary.data);
      acknowledged = true;
      return { accountId, nonce: delta.nonce, ackScheme: 'ecdsa', ackPubkey: ack.publicKey, ackSig: await ack.signCommitment(review.id) };
    });
    useLocalProver(t, secondDevice);
    await t.test('canceling an import or restoration stops after its in-flight lookup and releases native records', async t => {
      t.mock.method(guardianApi, 'getDeltaHistory', async () => ({ entries: [] }));
      const stop = new AbortController();
      const freed = t.mock.fn();
      t.mock.method(RpcClient.prototype, 'getNotesById', async () => {
        stop.abort();
        return [{ free: freed }, { free: freed }];
      });
      const header = t.mock.method(RpcClient.prototype, 'getBlockHeaderByNumber');
      await assert.rejects(second.importSwapReturn({ ...delivery, confirmDisclosure: () => true, signal: stop.signal }),
        { name: 'AbortError' });
      await second.getHistory();
      assert.equal(freed.mock.callCount(), 2);
      assert.equal(header.mock.callCount(), 0);

      const dismiss = new AbortController();
      const preview = t.mock.method(secondDevice.transactions, 'preview');
      t.mock.method(guardianApi, 'getDeltaProposal', async () => { dismiss.abort(); return creation; });
      await assert.rejects(second.restoreSwapOffer({ operation: handles[0], files: backup!, confirmDisclosure: () => true,
        signal: dismiss.signal }), { name: 'AbortError' });
      await second.getHistory();
      assert.equal(preview.mock.callCount(), 0);
      assert.equal(push.mock.callCount(), 0);
      assert.equal(spendPrompts, 1);
    });
    await t.test('rejects inconsistent maker backups before disclosure or remote lookup', async t => {
      const files = backup!;
      const disclose = t.mock.fn(() => true);
      const sync = t.mock.method(secondDevice, 'syncChain');
      const lookup = t.mock.method(guardianApi, 'getDeltaProposal');
      for (const operation of statusOnlyHandles(handles[0])) {
        await assert.rejects(second.restoreSwapOffer({ operation, files, confirmDisclosure: disclose }), /approval expiry/i);
      }
      for (const change of [{ makerId: maker.id().toString() }, { proposalId: canceled.id }]) {
        await assert.rejects(second.restoreSwapOffer({
          operation: handles[0], files: { ...files, ...change }, confirmDisclosure: disclose,
        }), /maker account or proposal/i);
      }
      const changeHint = (bytes: Uint8Array) => {
        const file = NoteFile.deserialize(bytes);
        return Uint8Array.from(NoteFile.fromExpectedNote(file.noteDetails()!, file.noteTag()!, handles[0].scanFrom + 1).serialize());
      };
      for (const change of [
        { offer: { ...files.offer, amount: files.offer.amount + 1n } },
        { request: { ...files.request, faucetId: second.tokenId } },
        { noteId: canceled.noteId },
        { returnFile: files.offerFile },
        { offerFile: changeHint(files.offerFile), returnFile: changeHint(files.returnFile) },
      ]) {
        await assert.rejects(second.restoreSwapOffer({ operation: handles[0], files: { ...files, ...change }, confirmDisclosure: disclose }));
      }
      assert.deepEqual([disclose.mock.callCount(), sync.mock.callCount(), lookup.mock.callCount()], [0, 0, 0]);
    });
    // Another recorded approval from this same wallet cannot authorize this offer.
    const entry = previous.cosignerSigs[0];
    assert.equal(entry.signature.scheme, 'ecdsa');
    const wrong = await ownerWallet.signTypedData({ domain: { name: 'Miden Transaction', version: '1' },
      types: { MidenTransaction: [{ name: 'txSummaryHash', type: 'bytes32' }] }, primaryType: 'MidenTransaction',
      message: { txSummaryHash: canceled.id as `0x${string}` } });
    creation.status = { ...previous, cosignerSigs: [{ ...entry, signature: { ...entry.signature, signature: wrong } }] };
    await assert.rejects(resume(), /does not verify/i);
    creation.status = { ...previous, cosignerSigs: [] };
    await assert.rejects(resume(), /does not hold/i);
    creation.status = previous;
    await assert.rejects(resume(true, { ...handles[0], approvalExpiresAt: review.expiresAt + 1 }), /approval window/i);
    const beforeRestore = restoreConsents;
    const restored = await resume();
    assert.equal(restoreConsents, beforeRestore + 1);
    assert.deepEqual(restored, review);
    acknowledged = true;
    await assert.rejects(second.authorize(restored.id), /already recorded a delta/i);
    assert.equal(await second.verifySwapOfferCreation(restored.operation, restored.noteId), false);
    acknowledged = false;
    await t.test('canceling after the signed creation is read prevents a new Guardian candidate', async t => {
      const operation = new AbortController();
      let proving = false;
      const read = guardianApi.getDeltaProposal;
      t.mock.method(guardianApi, 'getDeltaProposal', async function (this: GuardianHttpClient, ...args: Parameters<typeof read>) {
        const result = await read.apply(this, args);
        if (proving) operation.abort();
        return result;
      });
      await assert.rejects(second.authorize(restored.id, operation.signal, stage => { proving = stage === 'proving'; }), { name: 'AbortError' });
      assert.deepEqual([push.mock.callCount(), spendPrompts], [0, 1]);
      assert.equal(handles.at(-1)?.txId, undefined);
    });
    await resume();
    await second.authorize(restored.id);
    assert.deepEqual([spendPrompts, post.mock.callCount(), put.mock.callCount(), push.mock.callCount()], [1, initialPosts + 1, initialPuts, 1]);
    const submitted = handles.at(-1)!;
    assert.equal(submitted.proposalId, review.id);
    assert.ok(submitted.txId);
    await advance(secondDevice);
    assert.equal(await secondDevice.accounts.getBalance(accountId, pay.faucetId), 100n - pay.amount);
    canonical = true;
    assert.equal(await second.verifySwapOfferCreation(restored.operation, canceled.noteId), false);
    assert.equal(await second.verifySwapOfferCreation(canceled.operation, restored.noteId), false);
    assert.equal(await second.verifySwapOfferCreation(restored.operation, restored.noteId), true);
  });

  for (const kind of ['fungible', 'non-fungible'] as const) {
    await t.test(`a second wallet funds the backed-up ${kind} note with the recorded approval`, async t => {
      let ledger = chain, opening = accountFile;
      let selected: NonFungibleAsset | undefined;
      if (kind === 'non-fungible') {
        ledger = await openDevice(chain, accountFile);
        const { note, asset } = await mintNonFungibleFixture(ledger, taker.id());
        await advance(ledger);
        await consume(ledger, note);
        selected = { issuerId: asset.faucetId().toString(), vaultKey: asset.vaultKey().toHex(), value: asset.intoWord().toHex() };
        opening = await ledger.accounts.export(taker.id());
        const funded = opening.account(), current = { ...state, commitment: funded.to_commitment().toHex(),
          stateJson: { data: Buffer.from(funded.serialize()).toString('base64') } };
        t.mock.method(guardianApi, 'getState', async () => current);
        t.mock.method(guardianApi, 'getStateTail', async () => ({ state: current, queue: [], acceptsSubmissions: true }));
        t.mock.method(guardianApi, 'getCanonicalNonce', async () => ({ accountId: current.accountId, nonce: Number(funded.nonce().asInt()), commitment: current.commitment }));
      }
      const firstDevice = await openDevice(ledger, opening), secondDevice = await openDevice(ledger, opening);
      const factory = t.mock.method(MidenClient, 'create', async () => firstDevice);
      const ethereum = privateKeyToAccount(bytesToHex(owner.serialize().subarray(1)));
      let spendingSignatures = 0;
      const wallet = fromTypedDataSigner({ address: ethereum.address, signTypedData: async data => {
        if (data.primaryType === 'MidenTransaction') spendingSignatures++;
        return ethereum.signTypedData(data);
      } });
      const handles: OperationHandle[] = [];
      const open = () => connectMiden({ wallet, signal: new AbortController().signal, network: { ...network, tokenId: session.tokenId },
        onOperationUpdate: handle => { handles.push(handle); } });
      const first = await open();
      t.after(() => first.close());
      const rows = [{ faucetId: pay.faucetId, amount: 3n }], to = maker.id().toString();
      const postsBefore = post.mock.callCount(), sync = t.mock.method(firstDevice, 'syncChain');
      const initialAsset = selected && { ...selected };
      type Backup = PrivateFungibleNoteFile | PrivateNonFungibleNoteFile;
      const prepare = (approve: boolean, saveNoteFile: (file: Backup) => Promise<void>) => {
        const options = {
          to, ...(selected ? { asset: selected } : { assets: rows }),
          saveNoteFile(file: Backup) {
            assert.equal(this, options);
            return saveNoteFile(file);
          },
          confirmDisclosure(details: PrivateFungibleSendDisclosure | PrivateNonFungibleSendDisclosure) {
            assert.equal(this, options);
            assert.equal(details.guardian.receives, 'full-private-note-and-signed-summary');
            assert.equal(details.recipientId, to);
            assert.deepEqual('asset' in details ? details.asset : details.assets,
              initialAsset ?? [{ faucetId: pay.faucetId, amount: 3n }]);
            return approve;
          },
        };
        const pending = 'asset' in options ? first.preparePrivateNonFungibleSend(options) : first.preparePrivateFungibleSend(options);
        options.confirmDisclosure = changedDisclosure;
        options.saveNoteFile = async () => assert.fail('The note writer changed after preparation');
        return pending;
      };
      await assert.rejects(prepare(false, async () => assert.fail('A declined disclosure saved a note')), /permission/i);
      assert.equal(sync.mock.callCount(), 0);

      let saved: Backup | undefined, storageAvailable = false;
      const pending = prepare(true, async file => {
        if (!storageAvailable) { file.bytes.fill(0); throw Error('Backup unavailable'); }
        saved = file;
      });
      if (selected) Object.assign(selected, { value: new Word(BigUint64Array.of(1n, 2n, 3n, 4n)).toHex() });
      else rows[0].amount++;
      const review = await pending;
      if ('asset' in review) assert.deepEqual(review.asset, initialAsset);
      else assert.deepEqual(review.assets, [{ faucetId: pay.faucetId, amount: 3n }]);
      await assert.rejects(first.authorize(review.id), /backup unavailable/i);
      assert.deepEqual([spendingSignatures, handles.length, post.mock.callCount()], [0, 0, postsBefore]);
      storageAvailable = true;
      controls.loseWriteAndRead = true;
      await assert.rejects(first.authorize(review.id), { code: 'approval_publication_unknown', proposalId: review.id });
      const backup = saved;
      assert.ok(backup);
      assert.deepEqual([handles[0], spendingSignatures, post.mock.callCount()], [review.operation, 1, postsBefore + 1]);
      await assert.rejects(first.prepareSend({ to, amount: 1n, faucetId: pay.faucetId }), { code: 'account_busy' });
      await first.close();

      factory.mock.mockImplementation(async () => secondDevice);
      const second = await open();
      t.after(() => second.close());
      const disclose = t.mock.fn(() => true);
      const restoreOptions = <File extends Backup>(operation: OperationHandle, file: File) => {
        const options = {
          operation, file,
          confirmDisclosure() {
            assert.equal(this, options);
            assert.equal(this.file, backup);
            return disclose();
          },
        };
        return options;
      };
      const restore = (operation: OperationHandle, file = backup) => {
        if ('asset' in file) {
          const options = restoreOptions(operation, file);
          const pending = second.restoreSignedPrivateNonFungibleSend(options);
          options.confirmDisclosure = changedDisclosure;
          return pending;
        }
        const options = restoreOptions(operation, file);
        const pending = second.restoreSignedPrivateFungibleSend(options);
        options.confirmDisclosure = changedDisclosure;
        return pending;
      };
      // Changing the sender breaks the saved note before it can match the operation.
      await assert.rejects(restore(handles[0], { ...backup, senderId: to }), /backup and signed proposal must match/i);
      // Rebuild a consistent note for the other sender. Only the session's account check should reject it.
      const expected = NoteFile.deserialize(backup.bytes);
      const details = expected.noteDetails()!;
      const metadata = new NoteMetadata(maker.id(), NoteType.Private, expected.noteTag()!);
      const otherNote = new Note(details.assets(), metadata, details.recipient());
      const otherSender = { ...backup, senderId: to, noteId: otherNote.id().toString() };
      assert.notEqual(otherSender.noteId, backup.noteId);
      assert.notEqual(otherSender.senderId, second.id);
      assert.equal(otherSender.proposalId, handles[0].proposalId);
      await assert.rejects(restore(handles[0], otherSender), /sender account or proposal/i);
      await assert.rejects(restore({ ...handles[0], proposalId: '0x' + 'ab'.repeat(32) }), /sender account or proposal/i);
      await assert.rejects(restore({ ...handles[0], scanFrom: handles[0].scanFrom + 1 }),
        /backup and signed proposal must match/i);
      for (const operation of statusOnlyHandles(handles[0])) await assert.rejects(restore(operation), /approval expiry/i);
      assert.equal(disclose.mock.callCount(), 0);
      t.mock.method(guardianApi, 'getDelta', async () => {
        throw new GuardianHttpError(404, 'Not found', JSON.stringify({ code: 'delta_not_found', message: 'No delta', meta: { retryable: false } }));
      });
      const ack = new EcdsaSigner(guardian);
      const recorded = drafts.get(review.id)!;
      const push = t.mock.method(guardianApi, 'pushDelta', async (delta: ExecutionDelta) => {
        assert.equal(delta.deltaPayload.data, recorded.deltaPayload.txSummary.data);
        return { accountId, nonce: delta.nonce, ackScheme: 'ecdsa', ackPubkey: ack.publicKey, ackSig: await ack.signCommitment(review.id) };
      });
      useLocalProver(t, secondDevice);
      await assert.rejects(restore({ ...handles[0], approvalExpiresAt: review.expiresAt + 1 }), /approval window/i);
      const beforeRestore = disclose.mock.callCount();
      const restored = await restore(handles[0]);
      assert.equal(disclose.mock.callCount(), beforeRestore + 1);
      assert.deepEqual(restored, review);
      await second.authorize(restored.id);
      await advance(secondDevice);
      assert.equal(await secondDevice.accounts.getBalance(accountId, pay.faucetId), initialAsset ? 100n : 97n);
      if (initialAsset) {
        const funded = (await secondDevice.accounts.get(accountId))!;
        assert.ok(funded.vault().assets().every(piece => piece.vaultKey().toHex() !== initialAsset.vaultKey));
      }
      assert.ok(handles.at(-1)?.txId);
      assert.deepEqual([spendingSignatures, post.mock.callCount(), push.mock.callCount()], [1, postsBefore + 1, 1]);
    });
  }
});
