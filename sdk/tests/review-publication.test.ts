import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MidenClient, NoteFile, RpcClient, TransactionSummary } from '@miden-sdk/miden-sdk';
import { EcdsaSigner } from '@openzeppelin/miden-multisig-client';
import type { ExecutionDelta } from '@openzeppelin/guardian-client';
import { ApprovalPublicationError, type PrivateNoteFile } from '@gotty/miden';
import { MidenPilotWallet } from '@gotty/miden/miden';
import { withPartialOutput } from './helpers/partial-output.ts';
import { createGuardianFixture } from './helpers/guardian-fixture.ts';
import { useLocalProver } from './helpers/native-execution.ts';

test('private send reviews preserve consent, backups and publication state', async t => {
  const {
    accountFile, accountId, advance, approvals, chain, controls, device, drafts, earlierOffer, expectedReturn, full,
    guardian, guardianApi, listings, lookedUp, maker, network, noteId, now, openDevice, otherDraft, pay, post, previous,
    put, requestedToken, rpcNote, secondId, session, signer, taker,
  } = await createGuardianFixture(t);

  await t.test('a new order for the same offer keeps a distinct approval and its originating grant', async t => {
    const local = await openDevice(chain, accountFile);
    t.mock.method(MidenClient, 'create', async () => local);
    const wallet = await MidenPilotWallet.open({ ...network, tokenId: session.tokenId }, signer, () => {}, () => {});
    t.after(() => wallet.close());
    t.mock.method(RpcClient.prototype, 'getNotesById', async () => [rpcNote]);
    const before = listings.mock.callCount();
    const grant = new AbortController();
    const order = {
      noteId, noteBytes: Uint8Array.from(full), signal: grant.signal, reusePendingProposal: false, confirmations: 0,
      confirmDisclosure() { this.confirmations++; return true; },
    };
    const preparing = wallet.prepareSwapFill(order);
    order.noteBytes.fill(0);
    order.confirmDisclosure = () => assert.fail('An already prepared order switched callbacks');
    order.reusePendingProposal = true;
    const purchase = await preparing;
    assert.equal(order.confirmations, 1);
    assert.equal(listings.mock.callCount(), before);
    assert.notEqual(purchase.id, earlierOffer.id);
    assert.equal(purchase.operation.nonce, earlierOffer.nonce);
    assert.equal(purchase.noteId, noteId);
    assert.equal(purchase.paybackNoteId, expectedReturn.id().toString());
    grant.abort();
    await assert.rejects(wallet.authorize(purchase.id), { name: 'AbortError' });
    assert.equal(approvals.mock.callCount(), 0);
    wallet.cancelReview(purchase.id);
    // The unscoped wallet can still recover the older order for the same authenticated offer.
    const recovered = await wallet.prepareSwapFill({ noteId, noteBytes: full, confirmDisclosure: () => true });
    assert.equal(recovered.id, earlierOffer.id);
    assert.equal(listings.mock.callCount(), before + 1);
    wallet.cancelReview(recovered.id);
  });
  await t.test('a host can supply private payment preferences through getters and non-enumerable fields', async () => {
    const scope = new AbortController();
    class Payment {
      to = maker.id().toString();
      amount = 4n;
      faucetId = pay.faucetId;
      get visibility() { return 'private' as const; }
      get signal() { return scope.signal; }
      get reusePendingProposal() { return false; }
      confirmed = false;
      saved?: PrivateNoteFile;
      confirmDisclosure() { this.confirmed = true; return true; }
      async saveNoteFile(file: PrivateNoteFile) { this.saved = file; }
    }
    const payment = new Payment();
    const before = listings.mock.callCount();
    const preparing = session.prepareSend(payment);
    payment.amount = 11n;
    payment.confirmDisclosure = () => assert.fail('The payment switched disclosure methods');
    payment.saveNoteFile = async () => assert.fail('The payment switched backup writers');
    const review = await preparing;
    try {
      assert.equal(review.visibility, 'private');
      assert.equal(review.kind, 'send');
      assert.equal(review.amount, 4n);
      assert.equal(payment.confirmed, true);
      assert.equal(listings.mock.callCount(), before);
      await assert.rejects(session.authorize(review.id), /journal unavailable/i);
      assert.equal(payment.saved?.noteId, review.noteId);
      scope.abort();
      await assert.rejects(session.authorize(review.id), { name: 'AbortError' });
      assert.equal(approvals.mock.callCount(), 0);
    } finally { session.cancelReview(review.id); }

    const declined = new Payment();
    Object.defineProperty(declined, 'visibility', { value: 'private', enumerable: false });
    Object.defineProperty(declined, 'signal', { value: new AbortController().signal });
    declined.confirmDisclosure = () => false;
    await assert.rejects(session.prepareSend(declined), /permission/i);
  });
  await t.test('a host can leave out the backup and still reach the wallet', async () => {
    const options = { to: maker.id().toString(), confirmDisclosure: () => true };
    const transfer = { ...options, faucetId: pay.faucetId, amount: 3n, visibility: 'private' as const, reusePendingProposal: false };
    const assets = [{ faucetId: pay.faucetId, amount: 3n }];
    const invalid = { saveNoteFile: 'backup' as never };
    await assert.rejects(session.prepareSend({ ...transfer, ...invalid }), /saveNoteFile as a function/i);
    await assert.rejects(session.preparePrivateFungibleSend({ ...options, assets, ...invalid }), /saveNoteFile as a function/i);
    controls.allowJournal = true;
    for (const prepare of [() => session.prepareSend(transfer), () => session.preparePrivateFungibleSend({ ...options, assets })]) {
      const review = await prepare();
      await assert.rejects(session.authorize(review.id), /wallet declined/i);
      session.cancelReview(review.id);
    }
    assert.equal(approvals.mock.callCount(), 2);
    approvals.mock.resetCalls();
    controls.allowJournal = false;
  });
  await t.test('distinct purchases get fresh proposals while an ordinary send recovers the signed transfer', async t => {
    const payment = { to: maker.id().toString(), faucetId: pay.faucetId, amount: 7n };
    const existing = await previous.createP2idProposal(payment.to, payment.faucetId, payment.amount, {
      approvalExpirationDelta: 32, signOnCreate: true,
    });
    t.after(() => { drafts.delete(existing.id); });
    const before = listings.mock.callCount();
    const firstOptions = { ...payment, reusePendingProposal: false };
    const preparing = session.prepareSend(firstOptions);
    firstOptions.reusePendingProposal = true;
    const first = await preparing;
    session.cancelReview(first.id);
    const second = await session.prepareSend({ ...payment, reusePendingProposal: false });
    session.cancelReview(second.id);
    assert.equal(listings.mock.callCount(), before);
    assert.equal(new Set([existing.id, first.id, second.id]).size, 3);
    assert.equal(first.operation.nonce, second.operation.nonce);

    const recovered = await session.prepareSend(payment);
    assert.equal(recovered.id, existing.id);
    assert.equal(recovered.operation.nonce, first.operation.nonce);
    assert.equal(listings.mock.callCount(), before + 1);
    session.cancelReview(recovered.id);
  });
  const originalIds = [...drafts.keys()];
  // More previews than Guardian's default 20 pending proposals must be dismissible at one nonce.
  for (let amount = 1n; amount <= 21n; amount++) {
    const transfer = await session.prepareSend({ to: maker.id().toString(), faucetId: pay.faucetId, amount });
    session.cancelReview(transfer.id);
  }
  assert.deepEqual([...drafts.keys()], originalIds);
  assert.deepEqual(lookedUp, []);
  const fill = () => session.prepareSwapFill({ noteId, noteBytes: Uint8Array.from(full),
    confirmDisclosure: details => details.noteId === noteId });
  // The exported response must still describe the offer that passed the list filter.
  controls.changedMetadata = drafts.get(otherDraft.id)!.deltaPayload.metadata;
  await assert.rejects(fill(), /stored proposal differs/i);
  assert.deepEqual(lookedUp, [noteId]);
  controls.changedMetadata = undefined;
  assert.equal((await fill()).id, earlierOffer.id);
  assert.deepEqual(lookedUp, [noteId, noteId]);
  assert.equal(approvals.mock.callCount(), 0);
  assert.ok((await device.notes.get(noteId))?.isAuthenticated());
  assert.equal(await device.notes.get(secondId), null);

  await t.test('review cancellation, approval publication and recovery use the original private note', async t => {
    // The recipient's file and the journal must be saved before a wallet prompt or Guardian write.
    const files: { id: string; bytes: Uint8Array }[] = [];
    const privateSend = await session.prepareSend({ to: maker.id().toString(), amount: 4n, faucetId: pay.faucetId,
      visibility: 'private', confirmDisclosure: () => true,
      saveNoteFile: async file => { files.push({ id: file.noteId, bytes: file.bytes }); } });
    assert.equal(privateSend.kind, 'send');
    assert.equal(privateSend.visibility, 'private');
    assert.deepEqual(lookedUp, [noteId, noteId]);
    await assert.rejects(session.authorize(privateSend.id), /journal unavailable/i);
    assert.equal(approvals.mock.callCount(), 0);
    controls.allowJournal = true;
    await assert.rejects(session.authorize(privateSend.id), /wallet declined/i);
    assert.deepEqual([...drafts.keys()], originalIds);
    assert.equal(put.mock.callCount(), 0);

    // A changed account while the wallet is open stops the signed create before its first POST.
    controls.walletAllowed = true;
    controls.pauseWhileSigning = true;
    await assert.rejects(session.authorize(privateSend.id), { code: 'account_busy' });
    assert.deepEqual([...drafts.keys()], originalIds);
    controls.pauseWhileSigning = false;
    controls.acceptsSubmissions = true;

    // The server stores the signed create but both its response and the first read are lost.
    controls.loseWriteAndRead = true;
    const unknownPublication = (error: unknown) => error instanceof ApprovalPublicationError &&
      error.code === 'approval_publication_unknown' && error.proposalId === privateSend.id;
    await assert.rejects(session.authorize(privateSend.id), unknownPublication);
    await assert.rejects(session.prepareSend({ to: maker.id().toString(), amount: 4n, faucetId: pay.faucetId,
      signal: new AbortController().signal, reusePendingProposal: false, visibility: 'private',
      confirmDisclosure: () => assert.fail('A new order must preserve the signed approval'), saveNoteFile: async () => {} }), { code: 'account_busy' });
    const storedPayment = drafts.get(privateSend.id)!;
    const storedSummary = TransactionSummary.deserialize(Uint8Array.from(Buffer.from(storedPayment.deltaPayload.txSummary.data, 'base64')));
    assert.equal(storedSummary.toCommitment().toHex(), privateSend.id);
    assert.ok(storedSummary.outputNotes().notes().some(output => output.id().toString() === privateSend.noteId));
    assert.equal(storedPayment.deltaPayload.metadata?.amount, '4');
    assert.equal(storedPayment.deltaPayload.metadata?.recipientId, maker.id().toString());
    assert.equal(storedPayment.status.status, 'pending');
    assert.equal(storedPayment.status.cosignerSigs.length, 1);
    const stopAfterApproval = new Error('Operation ended after approval');
    const untilApproved = (id: string) => {
      const operation = new AbortController();
      return session.authorize(id, operation.signal, stage => {
        if (stage === 'proving') operation.abort(stopAfterApproval);
      });
    };
    const afterWrite = post.mock.callCount();
    controls.losePreflight = true;
    await assert.rejects(session.resumeSignedApproval(privateSend.id), unknownPublication);
    controls.loseRead = true;
    await assert.rejects(session.resumeSignedApproval(privateSend.id), unknownPublication);
    controls.changedMetadata = { ...storedPayment.deltaPayload.metadata, requiredSignatures: 7 };
    await assert.rejects(untilApproved(privateSend.id), /stored proposal differs/i);
    controls.changedMetadata = undefined;
    await assert.rejects(untilApproved(privateSend.id), error => error === stopAfterApproval);
    assert.equal(post.mock.callCount(), afterWrite);
    assert.equal(approvals.mock.calls[1].arguments[0], privateSend.id);
    assert.equal(approvals.mock.callCount(), 2); // one cancellation and one actual signature
    assert.equal(put.mock.callCount(), 0);
    assert.equal(drafts.size, originalIds.length + 1);
    assert.ok(files.length > 0);
    assert.ok(files.every(file => file.id === privateSend.noteId));
    assert.ok(files.every(file => Buffer.from(file.bytes).equals(Buffer.from(files[0].bytes))));
    session.cancelReview(privateSend.id);

    // A legacy pending proposal accepts a relayed approval. Even a 409 is reconciled by its exact ID.
    const legacyFill = await fill();
    assert.equal(legacyFill.id, earlierOffer.id);
    controls.loseApprovalResponse = true;
    await assert.rejects(untilApproved(legacyFill.id), error => error === stopAfterApproval);
    assert.equal(put.mock.callCount(), 1);
    assert.equal(put.mock.calls[0].arguments[0].commitment, earlierOffer.id);
    assert.equal(approvals.mock.callCount(), 3);
    assert.equal(drafts.size, originalIds.length + 1);
    session.cancelReview(legacyFill.id);

    // A stored summary can commit to the note without holding it. Then only a saved file can deliver this payment.
    const repeat = { to: maker.id().toString(), amount: 4n, faucetId: pay.faucetId, visibility: 'private' as const, confirmDisclosure: () => true };
    const { deltaPayload } = storedPayment, complete = deltaPayload.txSummary;
    const sent = storedSummary.outputNotes().notes().find(output => output.id().toString() === privateSend.noteId)!.intoFull()!;
    deltaPayload.txSummary = { data: Buffer.from(withPartialOutput(storedSummary, sent).serialize()).toString('base64') };
    await assert.rejects(session.prepareSend(repeat), /without a saved copy/i);
    const copied = await session.prepareSend({ ...repeat, saveNoteFile: async () => {} });
    assert.equal(copied.id, privateSend.id);
    session.cancelReview(copied.id);
    deltaPayload.txSummary = complete;

    // Execute the published approval against the real MockChain using a local Guardian acknowledgement.
    const recoveredPayment = await session.prepareSend(repeat);
    assert.equal(recoveredPayment.id, privateSend.id);
    const localGuardian = new EcdsaSigner(guardian);
    t.mock.method(guardianApi, 'pushDelta', async (delta: ExecutionDelta) => {
      const summary = TransactionSummary.deserialize(Uint8Array.from(Buffer.from(delta.deltaPayload.data, 'base64')));
      const id = summary.toCommitment().toHex();
      assert.equal(id, privateSend.id);
      return { accountId, nonce: delta.nonce, ackScheme: 'ecdsa', ackPubkey: localGuardian.publicKey,
        ackSig: await localGuardian.signCommitment(id) };
    });
    useLocalProver(t, device);
    await session.authorize(recoveredPayment.id);
    await advance(device);
    assert.equal(await device.accounts.getBalance(taker.id(), requestedToken.id()), 96n);
    t.mock.method(guardianApi, 'getDelta', async () => ({ ...storedPayment, status: { status: 'canonical', timestamp: now } }));
    const delivery = await session.getPrivateNoteFile({ nonce: recoveredPayment.operation.nonce, noteId: privateSend.noteId });
    assert.ok(delivery && Buffer.from(delivery.bytes).equals(Buffer.from(files[0].bytes)));
    const recipient = await openDevice(device, await chain.accounts.export(maker.id()));
    await recipient.notes.import(NoteFile.deserialize(delivery.bytes));
    await recipient.syncChain();
    const received = (await recipient.notes.get(privateSend.noteId))!;
    assert.ok(received.isAuthenticated());
    assert.equal(received.details().assets().fungibleAssets()[0].amount(), 4n);
    assert.equal(approvals.mock.callCount(), 3);
  });
});
