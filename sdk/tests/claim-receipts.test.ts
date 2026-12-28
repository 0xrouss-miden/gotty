import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  FetchedNote, InputNote, MidenClient, NoteDetails, NoteFile, NoteMetadata, NoteType, RpcClient,
  TransactionSummary, Word, type NoteId,
} from '@miden-sdk/miden-sdk';
import { EcdsaSigner } from '@openzeppelin/miden-multisig-client';
import type { ExecutionDelta } from '@openzeppelin/guardian-client';
import { PrivateClaimUnavailableError } from '@gotty/miden';
import { MidenPilotWallet } from '@gotty/miden/miden';
import type { OperationHandle } from '../src/miden/operation-recovery/types.ts';
import { createGuardianFixture } from './helpers/guardian-fixture.ts';
import { useLocalProver } from './helpers/native-execution.ts';

test('successive private P2ID claims each need consent and an exact receipt releases the first attempt', async t => {
  const {
    accountFile, accountId, advance, chain, drafts, earlierOffer, guardian, guardianApi, header, listings, network,
    nextPayout, now, offeredToken, openDevice, otherDraft, otherFetched, otherNote, otherProof, otherToken, owner,
    post, proof, rpcNote, secondId, session, state, taker,
  } = await createGuardianFixture(t);

  const local = await openDevice(chain, accountFile);
  t.mock.method(MidenClient, 'create', async () => local);
  const payoutSigner = new EcdsaSigner(owner);
  const sign = t.mock.method(payoutSigner, 'signCommitment');
  const saved: OperationHandle[] = [];
  let signedProposal: string | undefined;
  const hostNetwork = { ...network, tokenId: session.tokenId };
  const wallet = await MidenPilotWallet.open(hostNetwork, payoutSigner, () => {}, undefined,
    { onOperationUpdate: handle => {
      if (handle.proposalId === signedProposal && !handle.txId) throw new Error('The saved pre-approval checkpoint is no longer writable.');
      saved.push(handle);
    } });
  t.after(() => wallet.close());
  t.mock.method(guardianApi, 'getDeltaHistory', async () => ({ entries: [] }));
  const rpc = RpcClient.prototype;
  let included = true, spent: number | undefined, badProof = false;
  const lookup = t.mock.method(rpc, 'getNotesById', async (ids: NoteId[]) => {
    assert.deepEqual(ids.map(id => id.toString()), [secondId]);
    return included ? [new FetchedNote(otherNote.id(), otherNote.metadata(), badProof ? proof : otherProof)] : [];
  });
  const block = otherProof.location().blockNum();
  const checkSpent = t.mock.method(rpc, 'getNullifierCommitHeight', async (id: Word, from: number) => {
    assert.equal(id.toHex(), otherNote.nullifier().toHex());
    assert.equal(from, block);
    return spent;
  });
  const noteBytes = Uint8Array.from(NoteFile.fromExpectedNote(new NoteDetails(otherNote.assets(), otherNote.recipient()),
    otherNote.metadata().tag(), block).serialize());
  const payout = { noteId: secondId, noteBytes, faucetId: offeredToken.id().toString(), amount: 1n, reusePendingProposal: false,
    confirmDisclosure: () => true };
  const rawPayout = { ...payout, noteBytes: Uint8Array.from(otherNote.serialize()) };
  const unavailable = (reason: PrivateClaimUnavailableError['reason']) =>
    (error: unknown) => error instanceof PrivateClaimUnavailableError && error.noteId === secondId && error.reason === reason;
  await assert.rejects(wallet.preparePrivateClaim({ ...payout, amount: 2n }));
  await assert.rejects(wallet.preparePrivateClaim({ ...payout, confirmDisclosure: () => false }));
  const withdrawn = Object.create(payout);
  Object.defineProperty(withdrawn, 'signal', { value: AbortSignal.abort() });
  await assert.rejects(wallet.preparePrivateClaim(withdrawn), { name: 'AbortError' });
  const grant = new AbortController();
  let entered!: () => void;
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  const preparing = wallet.preparePrivateClaim({ ...payout, signal: grant.signal,
    confirmDisclosure: () => { entered(); return new Promise<boolean>(() => {}); } });
  await waiting;
  grant.abort();
  await assert.rejects(preparing, { name: 'AbortError' });
  await wallet.getHistory(); // Wait for the canceled native operation to release its client.
  assert.equal(lookup.mock.callCount(), 0);
  const duringLookup = new AbortController();
  let started!: () => void, release!: () => void;
  const reading = new Promise<void>(resolve => { started = resolve; });
  const pause = new Promise<void>(resolve => { release = resolve; });
  lookup.mock.mockImplementationOnce(async () => { started(); await pause; return [otherFetched]; });
  const pending = wallet.preparePrivateClaim({ ...payout, signal: duringLookup.signal });
  await reading;
  duringLookup.abort();
  try { await assert.rejects(pending, { name: 'AbortError' }); }
  finally { release(); }
  await wallet.getHistory();
  assert.equal(checkSpent.mock.callCount(), 0);
  assert.equal(await local.notes.get(secondId), null);
  included = false;
  await assert.rejects(wallet.preparePrivateClaim(payout), unavailable('awaiting-inclusion'));
  included = true;
  for (const prepare of [
    () => wallet.preparePrivateClaim(payout),
    () => wallet.preparePrivateFungibleClaim({ ...payout, expectedAssets: [{ faucetId: payout.faucetId, amount: payout.amount }] }),
  ]) {
    lookup.mock.mockImplementationOnce(async () => [new FetchedNote(rpcNote.noteId, otherNote.metadata(), otherProof)]);
    await assert.rejects(prepare(), /does not match/i);
    lookup.mock.mockImplementationOnce(async () => [otherFetched, new FetchedNote(otherNote.id(), otherNote.metadata(), otherProof)]);
    await assert.rejects(prepare(), /multiple notes/i);
  }
  assert.equal(checkSpent.mock.callCount(), 0);
  assert.equal(await local.notes.get(secondId), null);
  badProof = true;
  await assert.rejects(wallet.preparePrivateClaim(payout), /inclusion proof/i);
  assert.equal(checkSpent.mock.callCount(), 0);
  badProof = false;
  const otherCreator = new NoteMetadata(otherToken.id(), NoteType.Private, otherNote.metadata().tag());
  assert.notEqual(otherCreator.sender().toString(), otherNote.metadata().sender().toString());
  for (const original of [payout, rawPayout]) {
    lookup.mock.mockImplementationOnce(async () => [new FetchedNote(otherNote.id(), otherCreator, otherProof)]);
    await assert.rejects(wallet.preparePrivateClaim(original), /on-chain commitment/);
  }
  const crossedProof = Uint8Array.from(NoteFile.fromInputNote(InputNote.authenticated(otherNote, proof)).serialize());
  await assert.rejects(wallet.preparePrivateClaim({ ...payout, noteBytes: crossedProof }), /file.*inclusion proof/i);
  spent = block + 1;
  await assert.rejects(wallet.preparePrivateClaim(payout), /invalid.*consumption block/i);
  // Only a node that has reached the reported consumption can settle the claim.
  const tip = t.mock.method(rpc, 'getBlockHeaderByNumber', async (n?: number) =>
    n === undefined ? { blockNum: () => block + 2 } : header);
  await assert.rejects(wallet.preparePrivateClaim(payout), unavailable('consumed'));
  assert.equal(await local.notes.get(secondId), null);
  spent = undefined;
  const lists = listings.mock.callCount();
  const review = await wallet.preparePrivateClaim({ ...payout, confirmDisclosure(info) {
    assert.deepEqual([info.guardian.url, info.rpc.url, info.prover.url], [network.guardianUrl, network.rpcUrl, network.proverUrl]);
    hostNetwork.proverUrl = 'https://changed-prover.invalid';
    assert.deepEqual([info.action, info.accountId, info.recipientId, info.noteId, info.faucetId, info.amount, info.rpc.noteLookup],
      ['claim', accountId, accountId, secondId, payout.faucetId, 1n, 'input-note-id']);
    return true;
  } });
  assert.equal(listings.mock.callCount(), lists);
  assert.notEqual(review.id, otherDraft.id);
  assert.deepEqual([review.kind, review.visibility, review.noteId, review.recipientId, review.senderId, review.faucetId, review.amount],
    ['claim', 'private', secondId, accountId, otherNote.metadata().sender().toString(), payout.faucetId, 1n]);
  await assert.rejects(wallet.preparePrivateClaim(payout), { code: 'account_busy' });
  spent = block + 2;
  await assert.rejects(wallet.authorize(review.id), unavailable('consumed'));
  assert.equal(sign.mock.callCount(), 0);
  wallet.cancelReview(review.id);
  tip.mock.restore();
  spent = undefined;
  const approved = await wallet.preparePrivateClaim(rawPayout);
  assert.equal(approved.senderId, otherNote.metadata().sender().toString());
  let expectedApproval = approved.id;
  const localGuardian = new EcdsaSigner(guardian);
  t.mock.method(guardianApi, 'pushDelta', async (delta: ExecutionDelta) => {
    const summary = TransactionSummary.deserialize(Uint8Array.from(Buffer.from(delta.deltaPayload.data, 'base64')));
    assert.equal(summary.toCommitment().toHex(), expectedApproval);
    return { accountId, nonce: delta.nonce, ackScheme: 'ecdsa', ackPubkey: localGuardian.publicKey,
      ackSig: await localGuardian.signCommitment(expectedApproval) };
  });
  useLocalProver(t, local, network.proverUrl);
  const balance = await local.accounts.getBalance(taker.id(), offeredToken.id());
  const uncertain = { code: 'approval_publication_unknown', proposalId: approved.id };
  post.mock.mockImplementationOnce(async () => { throw new TypeError('Guardian write response unavailable'); });
  await assert.rejects(wallet.authorize(approved.id), uncertain);
  signedProposal = approved.id;
  checkSpent.mock.mockImplementationOnce(async () => { throw new TypeError('Nullifier RPC unavailable'); });
  await assert.rejects(wallet.resumeSignedApproval(approved.id), uncertain);
  await wallet.resumeSignedApproval(approved.id);
  await advance(local);
  assert.equal(sign.mock.callCount(), 1);
  assert.equal(await local.accounts.getBalance(taker.id(), offeredToken.id()), balance + payout.amount);
  assert.equal((await local.notes.get(secondId))?.isConsumed(), true);

  // A receipt check should release only this exact completed operation, without synchronizing another payout.
  const handle = saved.at(-1)!;
  const committed = (await local.transactions.list()).find(row => row.id().toHex() === handle.txId)!;
  const updatedAccount = (await local.accounts.get(accountId))!;
  const canonicalState = { ...state, commitment: updatedAccount.to_commitment().toHex(),
    stateJson: { data: Buffer.from(updatedAccount.serialize()).toString('base64') } };
  t.mock.method(guardianApi, 'getState', async () => canonicalState);
  t.mock.method(guardianApi, 'getStateTail', async () => ({ state: canonicalState, queue: [], acceptsSubmissions: true }));
  t.mock.method(guardianApi, 'getCanonicalNonce', async () => ({
    accountId, nonce: Number(updatedAccount.nonce().asInt()), commitment: canonicalState.commitment,
  }));
  let canonical = false;
  t.mock.method(guardianApi, 'getDelta', async () => ({ ...drafts.get(approved.id)!, newCommitment: committed.finalAccountState().toHex(),
    status: { status: canonical ? 'canonical' : 'candidate', timestamp: now } }));
  // The local record's blockNum is the reference block. The RPC reports inclusion.
  const inclusionBlock = committed.transactionStatus().getBlockNum()!;
  assert.ok(inclusionBlock > handle.scanFrom);
  const indexed = { id: () => committed.id(), accountId: () => committed.accountId(), blockNum: () => inclusionBlock };
  t.mock.method(rpc, 'getBlockHeaderByNumber', async (n?: number) => n === undefined ? { blockNum: () => inclusionBlock } : header);
  t.mock.method(rpc, 'syncTransactions', async (from: number, to: number) => inclusionBlock >= from && inclusionBlock <= to ? [indexed] : []);
  const laterNote = nextPayout.result.executedTransaction().userOutputNotes()[0].intoFull()!;
  const laterId = laterNote.id().toString();
  const laterRecord = (await chain.notes.get(laterId))!;
  const disclose = t.mock.fn(() => true);
  const later = { ...payout, noteId: laterId, faucetId: otherToken.id().toString(), amount: 2n, confirmDisclosure: disclose,
    noteBytes: Uint8Array.from(NoteFile.fromInputNote(laterRecord.toInputNote()).serialize()) };
  assert.equal((await wallet.getOperationStatus(handle)).status, 'pending');
  await assert.rejects(wallet.preparePrivateClaim(later), { code: 'account_busy' });
  canonical = true;
  assert.equal((await wallet.getOperationStatus({ ...handle, proposalId: earlierOffer.id })).status, 'unknown');
  const firstReceipt = { status: 'confirmed', receipt: { proposalId: approved.id, txId: handle.txId, block: inclusionBlock } };
  assert.deepEqual(await wallet.getOperationStatus({ ...handle, scanFrom: handle.scanFrom - 1 }), firstReceipt);
  await assert.rejects(wallet.preparePrivateClaim(later), { code: 'account_busy' });
  assert.equal(disclose.mock.callCount(), 0);
  assert.deepEqual(await wallet.getOperationStatus(handle), firstReceipt);
  lookup.mock.mockImplementation(async (ids: NoteId[]) => {
    assert.deepEqual(ids.map(id => id.toString()), [laterId]);
    assert.equal(disclose.mock.callCount(), 1);
    return [new FetchedNote(laterNote.id(), laterNote.metadata(), laterRecord.inclusionProof()!)];
  });
  checkSpent.mock.mockImplementation(async (n: Word, from: number) => {
    assert.equal(n.toHex(), laterNote.nullifier().toHex());
    assert.equal(from, block);
    return undefined;
  });
  const secondReview = await wallet.preparePrivateClaim(later);
  expectedApproval = secondReview.id;
  assert.equal(secondReview.operation.nonce, approved.operation.nonce + 1);
  await wallet.authorize(secondReview.id);
  await advance(local);
  assert.equal(sign.mock.callCount(), 2);
  assert.equal(await local.accounts.getBalance(taker.id(), otherToken.id()), later.amount);
  assert.equal((await local.notes.get(laterId))?.isConsumed(), true);
});
