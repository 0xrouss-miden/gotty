import { NoteDetails, NoteFile, NoteType, type MidenClient, type RpcClient } from '@miden-sdk/miden-sdk';
import {
  GuardianHttpError, type DeltaObject, type GuardianHttpClient, type ProposalMetadata as WireMetadata,
  type ProposalSignature, type Signer,
} from '@openzeppelin/guardian-client';
import {
  buildConsumeNotesTransactionRequestFromNotes, buildP2idTransactionRequest, CONSUME_NOTES_METADATA_VERSION_V2,
  executeForSummaryAtTip, MAX_CONSUME_NOTES_METADATA_BYTES, noteToBase64, summaryBoundBlockNum,
  type Multisig, type Proposal, type ProposalMetadata,
} from '@openzeppelin/miden-multisig-client';
import { PilotError } from './errors.ts';
import { storeAuthenticatedNote } from './private-notes.ts';

type Transfer = { recipient: string; faucetId: string; amount: bigint; visibility: 'public' | 'private' };
type Terms = Transfer | { noteId: string };

/** Retained only for this review, including a wallet approval whose upload may need reconciliation. */
export interface ReviewedProposal {
  proposal: Proposal;
  baseCommitment: string;
  metadata: WireMetadata;
  published: boolean;
  signed?: Proposal;
  noteFile?: { id: string; bytes: Uint8Array };
}

export async function buildLocalProposal(client: MidenClient, rpc: RpcClient, account: Multisig, signer: Signer,
  nonce: number, baseCommitment: string, terms: Terms, signal: AbortSignal): Promise<ReviewedProposal> {
  const accountId = account.accountId;
  const options = { accountId, signatureScheme: signer.scheme, approvalExpirationDelta: 32 };
  const handles: { free(): void }[] = [];
  function own<T extends { free(): void }>(handle: T): T { handles.push(handle); return handle; }
  try {
    let built: Awaited<ReturnType<typeof buildP2idTransactionRequest>>;
    let metadata: ProposalMetadata;
    let wire: WireMetadata;
    if ('recipient' in terms) {
      const { recipient, faucetId, amount, visibility } = terms;
      built = await buildP2idTransactionRequest(client, accountId, recipient, faucetId, amount, {
        ...options, noteType: visibility === 'private' ? NoteType.Private : NoteType.Public,
      });
      metadata = { proposalType: 'p2id', description: `Send ${amount} of asset ${faucetId.slice(0, 10)}... to ${recipient.slice(0, 10)}...`,
        recipientId: recipient, faucetId,
        amount: amount.toString(), noteType: visibility === 'private' ? 'private' : undefined };
      wire = { ...metadata };
    } else {
      const record = await client.notes.get(terms.noteId);
      if (!record || record.isConsumed()) throw new PilotError('The input note is no longer available.');
      own(record);
      const note = own(record.toNote());
      if (!record.isAuthenticated()) {
        // The private-claim disclosure already ran. Authenticate only this input, as the upstream consume builder does.
        signal.throwIfAborted();
        const [fetched] = await rpc.getNotesById([note.id()]);
        signal.throwIfAborted();
        if (!fetched || fetched.noteId.toString() !== terms.noteId ||
            (await storeAuthenticatedNote(client, note, fetched.inclusionProof, signal)).status !== 'imported') {
          throw new PilotError('The input note could not be authenticated.');
        }
      }
      const noteIds = [terms.noteId];
      const notes = [noteToBase64(note)];
      built = await buildConsumeNotesTransactionRequestFromNotes(client, [note], options);
      metadata = { proposalType: 'consume_notes', description: 'Consume 1 note(s)', noteIds,
        metadataVersion: CONSUME_NOTES_METADATA_VERSION_V2, notes };
      wire = { proposalType: 'consume_notes', description: metadata.description, noteIds,
        consumeNotesMetadataVersion: metadata.metadataVersion, consumeNotesNotes: notes };
    }
    own(built.request);
    own(built.salt);
    const summary = own(await executeForSummaryAtTip(client, accountId, built.request));
    const boundBlockNum = summaryBoundBlockNum(summary);
    const requiredSignatures = account.getEffectiveThreshold(metadata.proposalType);
    const salt = built.salt.toHex();
    const txSummary = btoa(Array.from(summary.serialize(), byte => String.fromCharCode(byte)).join(''));
    const proposal: Proposal = { id: own(summary.toCommitment()).toHex(), accountId, nonce, txSummary,
      signatures: [], status: 'pending', verification: { status: 'unchecked' },
      metadata: { ...metadata, boundBlockNum, requiredSignatures, saltHex: salt } };
    const guardianMetadata = { ...wire, boundBlockNum, requiredSignatures, salt };
    if (metadata.proposalType === 'consume_notes' &&
        new TextEncoder().encode(JSON.stringify(guardianMetadata)).byteLength > MAX_CONSUME_NOTES_METADATA_BYTES) {
      throw new PilotError('The input note is too large for a Guardian proposal.');
    }
    let noteFile: ReviewedProposal['noteFile'];
    if ('recipient' in terms && terms.visibility === 'private') {
      // This newly built note cannot already be included. Export the specific output the VM reviewed
      // without leaking a cancelled payment's note ID to the RPC.
      const [note, extra] = built.request.expectedOutputOwnNotes().map(own);
      const id = note && own(note.id()).toString();
      const outputNotes = own(summary.outputNotes()).notes().map(own);
      if (!note || !id || extra || own(note.metadata()).noteType() !== NoteType.Private ||
          !outputNotes.some(output => own(output.id()).toString() === id)) {
        throw new PilotError('The private note file differs from the reviewed output.');
      }
      const details = own(new NoteDetails(own(note.assets()), own(note.recipient())));
      const tag = own(own(note.metadata()).tag());
      const file = own(NoteFile.fromExpectedNote(details, tag, boundBlockNum));
      noteFile = { id, bytes: Uint8Array.from(file.serialize()) };
    }
    return { proposal, baseCommitment, metadata: guardianMetadata, published: false, noteFile };
  } finally {
    for (const handle of handles.reverse()) handle.free?.();
  }
}

/** Every signed write and any recovery read must refer to the bytes and base that were reviewed. */
function storedApprovals(draft: ReviewedProposal, delta: DeltaObject) {
  const { proposal, metadata } = draft;
  const stored = delta.deltaPayload.metadata;
  const keys = Object.keys({ ...metadata, ...stored }) as (keyof WireMetadata)[];
  if (delta.accountId !== proposal.accountId || delta.nonce !== proposal.nonce ||
      delta.prevCommitment.toLowerCase() !== draft.baseCommitment.toLowerCase() ||
      delta.deltaPayload.txSummary.data !== proposal.txSummary || delta.status.status !== 'pending' || !stored ||
      !keys.every(key => JSON.stringify(stored[key]) === JSON.stringify(metadata[key]))) {
    throw new PilotError('The stored proposal differs from the transaction you reviewed.');
  }
  return delta.status.cosignerSigs;
}

function hasApproval(draft: ReviewedProposal, delta: DeltaObject, signerId: string, expected: ProposalSignature): boolean {
  const held = storedApprovals(draft, delta).find(entry => entry.signerId.toLowerCase() === signerId.toLowerCase());
  if (!held) return false;
  const actual = held.signature;
  if (actual.scheme !== expected.scheme || actual.signature.toLowerCase() !== expected.signature.toLowerCase() ||
      (actual.scheme === 'ecdsa' && expected.scheme === 'ecdsa' &&
       (actual.publicKey?.toLowerCase() !== expected.publicKey?.toLowerCase() || actual.messageFormat !== expected.messageFormat))) {
    throw new PilotError('Guardian returned a different wallet approval for this review.');
  }
  return true;
}

export async function publishApproval(draft: ReviewedProposal, account: Multisig, guardian: GuardianHttpClient,
  signerId: string, check: () => void, validateState: () => Promise<void>): Promise<Proposal> {
  const { proposal } = draft;
  const mine = ({ signerId: id }: { signerId: string }) => id.toLowerCase() === signerId.toLowerCase();
  const get = () => guardian.getDeltaProposal(proposal.accountId, proposal.id);
  const retrying = Boolean(draft.signed);
  if (draft.published && !retrying) {
    const held = await get();
    check();
    const prior = proposal.signatures.find(mine);
    if (storedApprovals(draft, held).some(mine)) {
      // A second device may have recorded this exact approval while the review was open.
      const approved = prior ? proposal : await account.importProposal(JSON.stringify(await account.exportProposal(proposal.id)));
      check();
      const approval = approved.signatures.find(mine);
      if (approval && hasApproval(draft, held, signerId, approval.signature)) return approved;
      throw new PilotError('The stored approval differs from the one being recovered.');
    }
    if (prior) throw new PilotError('Guardian no longer holds the reviewed approval.');
  }
  if (!draft.signed) {
    if (!draft.published) {
      await account.importProposal(JSON.stringify({ accountId: proposal.accountId, nonce: proposal.nonce,
        commitment: proposal.id, txSummaryBase64: proposal.txSummary, metadata: proposal.metadata, signatures: [] }));
    }
    check();
    // This public upstream path re-executes the built-in metadata and signs only its verified commitment.
    await account.signProposalOffline(proposal.id);
    check();
    draft.signed = account.listProposals().find(item => item.id === proposal.id);
  }
  const signed = draft.signed;
  const approval = signed?.signatures.find(mine);
  if (!signed || !approval) throw new PilotError('The wallet approval for this review is unavailable.');
  // The wallet prompt or an earlier upload may have outlived this exact account state or expiry.
  await validateState();
  const { signerId: approvedBy, signature } = approval;
  if (retrying) {
    let stored: DeltaObject | undefined;
    try { stored = await get(); }
    catch (error) {
      if (!(error instanceof GuardianHttpError) || error.code !== 'proposal_not_found') throw error;
    }
    check();
    if (stored && hasApproval(draft, stored, signerId, signature)) return signed;
    draft.published = Boolean(stored);
  }

  let response: DeltaObject;
  try {
    check();
    if (!draft.published) {
      const pushed = await guardian.pushDeltaProposal({ accountId: proposal.accountId, nonce: proposal.nonce, deltaPayload: {
        baseCommitment: draft.baseCommitment, metadata: draft.metadata, txSummary: { data: proposal.txSummary },
        signatures: [{ signerId: approvedBy, signature }],
      } });
      check();
      if (pushed.commitment !== proposal.id) throw new PilotError('Guardian returned another proposal ID.');
      if (hasApproval(draft, pushed.delta, signerId, signature)) return signed;
      // A duplicate POST returns the stored draft without attaching its submitted signature.
      draft.published = true;
    }
    check();
    response = await guardian.signDeltaProposal({ accountId: proposal.accountId, commitment: proposal.id, signature });
  } catch (error) {
    check();
    if (error instanceof PilotError) throw error;
    // Includes proposal_already_signed. If the recovery read also fails, retain the approval for an explicit retry.
    try { response = await get(); }
    catch { check(); throw error; }
    check();
    if (!hasApproval(draft, response, signerId, signature)) throw error;
    return signed;
  }
  check();
  if (!hasApproval(draft, response, signerId, signature)) throw new PilotError('Guardian did not record the wallet approval.');
  return signed;
}
