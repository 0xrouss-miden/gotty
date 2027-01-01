import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { mockUndeployed } from './network.ts';
import { FetchedNote, MidenClient, RpcClient, TransactionSummary, type NoteId } from '@miden-sdk/miden-sdk';
import { EcdsaSigner, MultisigClient } from '@openzeppelin/miden-multisig-client';
import {
  GuardianHttpClient, GuardianHttpError, SESSION_REQUEST_VERSION, type DeltaObject, type DeltaProposalRequest,
  type SignProposalRequest,
} from '@openzeppelin/guardian-client';
import { MidenPilotWallet } from '@gotty/miden/miden';
import type { AccountSigner } from '../../src/miden/guardian/authority.ts';
import { supportNativeSummary } from './native-execution.ts';
import { createSwapChain } from './swap-fixture.ts';

/** The local Guardian stores wire responses. The pinned clients sign and execute real proposals. */
export async function createGuardianFixture(t: TestContext, signCommitmentWithSignal?: AccountSigner['signCommitmentWithSignal']) {
  const base = await createSwapChain(t);
  const {
    accountFile, accountId, chain, header, network, noteId, openDevice, otherProof, owner, rpcNote, secondId,
  } = base;
  const device = await openDevice(chain, accountFile);
  const account = (await device.accounts.get(accountId))!;
  const signer = new EcdsaSigner(owner);
  if (signCommitmentWithSignal) Object.assign(signer, { signCommitmentWithSignal });
  const now = new Date().toISOString();
  const commitment = account.to_commitment().toHex();
  const state = { accountId, commitment, stateJson: { data: Buffer.from(account.serialize()).toString('base64') },
    createdAt: now, updatedAt: now };
  const drafts = new Map<string, DeltaObject>();
  const controls = {
    changedMetadata: undefined as DeltaObject['deltaPayload']['metadata'] | undefined,
    loseWriteAndRead: false, loseRead: false, loseApprovalResponse: false, losePreflight: false,
    acceptsSubmissions: true, pauseWhileSigning: false, walletAllowed: false, allowJournal: false,
  };
  const signedBy = signer.signCommitment.bind(signer);
  const guardianApi = GuardianHttpClient.prototype;
  const publishOverHttp = guardianApi.pushDeltaProposal;
  // The local Guardian holds pending wire responses. Its clients generate and verify the actual proposals.
  t.mock.method(guardianApi, 'getStatus', async () => ({ status: 'ok', environment: 'testnet', version: '0.22.0',
    sessions: { requestAuthVersion: SESSION_REQUEST_VERSION } }));
  t.mock.method(guardianApi, 'lookupAccountByKeyCommitment', async () => ({ accounts: [{ accountId }] }));
  t.mock.method(guardianApi, 'getState', async () => state);
  t.mock.method(guardianApi, 'getStateTail', async () => ({ state, queue: [], acceptsSubmissions: controls.acceptsSubmissions }));
  t.mock.method(guardianApi, 'getCanonicalNonce', async () => {
    if (controls.losePreflight) { controls.losePreflight = false; throw new Error('Account status unavailable'); }
    return { accountId, nonce: Number(account.nonce().asInt()), commitment };
  });
  const listings = t.mock.method(guardianApi, 'getDeltaProposals', async () => [...drafts.values()]);
  t.mock.method(guardianApi, 'getDeltaProposal', async (_account: string, id: string) => {
    if (controls.loseRead) { controls.loseRead = false; throw new Error('Read response lost'); }
    const draft = drafts.get(id);
    if (!draft) throw new GuardianHttpError(404, 'Not found', JSON.stringify({
      code: 'proposal_not_found', message: 'Unknown proposal', meta: { retryable: false },
    }));
    return controls.changedMetadata ? { ...draft, deltaPayload: { ...draft.deltaPayload, metadata: controls.changedMetadata } } : draft;
  });
  const post = t.mock.method(guardianApi, 'pushDeltaProposal', async ({ accountId, nonce, deltaPayload }: DeltaProposalRequest) => {
    const proposed = TransactionSummary.deserialize(Uint8Array.from(Buffer.from(deltaPayload.txSummary.data, 'base64')));
    const id = proposed.toCommitment().toHex();
    const delta: DeltaObject = drafts.get(id) ?? { accountId, nonce, deltaPayload, prevCommitment: deltaPayload.baseCommitment ?? commitment,
      status: { status: 'pending', timestamp: now, proposerId: signer.commitment,
        cosignerSigs: deltaPayload.signatures.map(entry => ({ ...entry, timestamp: now })) } };
    drafts.set(id, delta);
    if (controls.loseWriteAndRead) {
      controls.loseWriteAndRead = false; controls.loseRead = true;
      throw new Error('Creation response lost');
    }
    return { commitment: id, delta };
  });
  const put = t.mock.method(guardianApi, 'signDeltaProposal', async (request: SignProposalRequest) => {
    const delta = drafts.get(request.commitment)!;
    assert.equal(delta.accountId, request.accountId);
    assert.equal(delta.status.status, 'pending');
    delta.status.cosignerSigs = [{ signerId: signer.commitment, signature: request.signature, timestamp: now }];
    if (controls.loseApprovalResponse) {
      controls.loseApprovalResponse = false;
      throw new GuardianHttpError(409, 'Conflict', JSON.stringify({
        code: 'proposal_already_signed', message: 'Approval recorded', meta: { retryable: false },
      }));
    }
    return delta;
  });
  const guardianId = base.guardian.publicKey().toCommitment().toHex();
  t.mock.method(guardianApi, 'getPubkey', async () => ({ commitment: guardianId, pubkey: new EcdsaSigner(base.guardian).publicKey }));
  t.mock.method(MultisigClient.prototype, 'startSession', async () => ({ storeId: `${guardianId}:${signer.commitment}`.toLowerCase() }));
  t.mock.method(MultisigClient.prototype, 'endSession', async () => true);
  mockUndeployed(t);
  t.mock.method(RpcClient.prototype, 'syncNotes', async () => ({ notes: () => [] }));
  const approvals = t.mock.method(signer, 'signCommitment', async (id: string) => {
    if (!controls.walletAllowed) throw new Error('Wallet declined');
    if (controls.pauseWhileSigning) controls.acceptsSubmissions = false;
    return signedBy(id);
  });
  supportNativeSummary(t);
  const previous = await new MultisigClient(chain, {
    guardianEndpoint: network.guardianUrl, midenRpcEndpoint: network.rpcUrl,
  }).load(accountId, new EcdsaSigner(owner));
  const otherDraft = await previous.createConsumeNotesProposal([secondId], { approvalExpirationDelta: 32 });
  const earlierOffer = await previous.createConsumeNotesProposal([noteId], { approvalExpirationDelta: 32 });
  const otherNote = (await chain.notes.get(secondId))!.toNote();
  const otherFetched = new FetchedNote(otherNote.id(), otherNote.metadata(), otherProof);
  const lookedUp: string[] = [];
  t.mock.method(RpcClient.prototype, 'getNotesById', async (ids: NoteId[]) => ids.flatMap(id => {
    lookedUp.push(id.toString());
    if (id.toString() === noteId) return [rpcNote];
    return id.toString() === secondId ? [otherFetched] : [];
  }));
  t.mock.method(RpcClient.prototype, 'getBlockHeaderByNumber', async () => header);
  t.mock.method(MidenClient, 'create', async () => device);
  const session = await MidenPilotWallet.open({ ...network, tokenId: (await device.feeFaucetId()).toString() },
    signer, () => {}, () => {}, { onOperationUpdate: () => { if (!controls.allowJournal) throw new Error('Journal unavailable'); } });
  t.after(() => session.close());
  return {
    ...base,
    account, approvals, commitment, controls, device, drafts, earlierOffer, guardianApi, listings, lookedUp, now,
    otherDraft, otherFetched, otherNote, post, previous, publishOverHttp, put, session, signer, state,
  };
}
