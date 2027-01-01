import { NoteType, type MidenClient, type RpcClient, type TransactionRequest, type TransactionSummary } from '@miden-sdk/miden-sdk';
import {
  GuardianHttpError, type DeltaObject, type GuardianHttpClient, type ProposalMetadata as WireMetadata,
  type ProposalSignature, type Signer,
} from '@openzeppelin/guardian-client';
import {
  buildConsumeNotesTransactionRequestFromNotes, buildP2idTransactionRequest, CONSUME_NOTES_METADATA_VERSION_V2,
  EcdsaFormat, executeForSummaryAtTip, isLikelyNetworkError, MAX_CONSUME_NOTES_METADATA_BYTES, noteToBase64, summaryBoundBlockNum, summarySalt,
  type Multisig, type Proposal, type ProposalMetadata,
} from '@openzeppelin/miden-multisig-client';
import { hashTypedData, hexToBytes, recoverPublicKey, type Hex } from 'viem';
import { WalletPromptRefusedError } from '../../evm/prompt.ts';
import { isNetworkUnavailable } from '../account/verify.ts';
import { ApprovalPublicationError, PilotError, ReviewPreflightError, SpendingSignatureRejectedError } from '../errors.ts';
import { expectedNoteFile, storeAuthenticatedNote, verifyPrivateInclusion } from '../notes/private.ts';
import { nativeHandleScope, withNativeHandles } from '../native-handles.ts';
import { validateReclaimAtBlock } from '../notes/recallable.ts';
import { signedSummaryAnchor } from '../transactions/id.ts';
import { reportMissingFee } from '../transactions/missing-fee.ts';

type Transfer = { recipient: string; faucetId: string; amount: bigint } & (
  { visibility: 'public'; reclaimAtBlock?: number } | { visibility: 'private'; reclaimAtBlock?: never }
);
type Terms = Transfer | { noteId: string };

/** Retained only for this review, including a wallet approval whose upload may need reconciliation. */
export interface ReviewedProposal {
  proposal: Proposal;
  baseCommitment: string;
  metadata: WireMetadata;
  published: boolean;
  signed?: Proposal;
  signatureUnknown?: boolean;
  publicationUnknown?: boolean;
  noteFile?: { id: string; bytes: Uint8Array };
}

/** Only this state rules out an earlier approval or publication by this review. */
export function isFreshProposal(draft: ReviewedProposal) {
  return !draft.signatureUnknown && !draft.published && !draft.publicationUnknown && !draft.signed && !draft.proposal.signatures.length;
}

/** Export the specific private output committed by the summary without a note lookup. */
function expectedPrivateP2id(request: TransactionRequest, summary: TransactionSummary, boundBlockNum: number) {
  return withNativeHandles(own => {
    const [note, extra] = request.expectedOutputOwnNotes().map(own);
    const id = note && own(note.id()).toString();
    const outputNotes = own(summary.outputNotes()).notes().map(own);
    if (!note || !id || extra || own(note.metadata()).noteType() !== NoteType.Private ||
        !outputNotes.some(output => own(output.id()).toString() === id)) {
      throw new PilotError('The private note file differs from the reviewed output.');
    }
    return { id, bytes: Uint8Array.from(expectedNoteFile(note, boundBlockNum, own).serialize()) };
  });
}

/** Rebuild a previously published output under the caller’s grant, without the upstream RPC exporter’s retries. */
export async function pendingPrivateP2idFile(client: MidenClient, sender: string, terms: Transfer,
  summary: TransactionSummary, expectedId: string, signal: AbortSignal): Promise<Uint8Array> {
  const scope = nativeHandleScope(), { own } = scope;
  try {
    const boundBlockNum = summaryBoundBlockNum(summary);
    signal.throwIfAborted();
    const built = await buildP2idTransactionRequest(client, sender, terms.recipient, terms.faucetId, terms.amount, {
      salt: own(summarySalt(summary)), noteType: NoteType.Private, boundBlockNum,
    });
    own(built.request);
    own(built.salt);
    signal.throwIfAborted();
    const file = expectedPrivateP2id(built.request, summary, boundBlockNum);
    if (file.id !== expectedId) throw new PilotError('The private note file differs from the reviewed output.');
    return file.bytes;
  } finally { scope.close(); }
}

export async function buildLocalProposal(client: MidenClient, rpc: RpcClient, account: Multisig, signer: Signer,
  nonce: number, baseCommitment: string, terms: Terms, signal: AbortSignal): Promise<ReviewedProposal> {
  const accountId = account.accountId;
  const options = { accountId, signatureScheme: signer.scheme, approvalExpirationDelta: 32 };
  const scope = nativeHandleScope(), { own } = scope;
  try {
    let built: Awaited<ReturnType<typeof buildP2idTransactionRequest>>;
    let metadata: ProposalMetadata;
    let wire: WireMetadata;
    if ('recipient' in terms) {
      const { recipient, faucetId, amount, visibility } = terms;
      let heights: { reclaimHeight?: number } = {};
      if ('reclaimAtBlock' in terms) {
        if (visibility !== 'public') throw new PilotError('Recallable funding requires a public note.');
        if (accountId.toLowerCase() === recipient.toLowerCase()) throw new PilotError('Choose a different recipient for the recallable payment.');
        heights = { reclaimHeight: validateReclaimAtBlock(terms.reclaimAtBlock) };
      }
      built = await buildP2idTransactionRequest(client, accountId, recipient, faucetId, amount, {
        ...options, ...heights, noteType: visibility === 'private' ? NoteType.Private : NoteType.Public,
      });
      metadata = { proposalType: 'p2id', description: `Send ${amount} of asset ${faucetId.slice(0, 10)}... to ${recipient.slice(0, 10)}...`,
        recipientId: recipient, faucetId, ...heights,
        amount: amount.toString(), noteType: visibility === 'private' ? 'private' : undefined };
      wire = { ...metadata };
    } else {
      const record = await client.notes.get(terms.noteId);
      if (record) own(record);
      signal.throwIfAborted();
      if (!record || record.isConsumed()) throw new PilotError('The input note is no longer available.');
      const note = own(record.toNote());
      if (!record.isAuthenticated()) {
        // The private-claim disclosure already ran. Authenticate only this input, as the upstream consume builder does.
        signal.throwIfAborted();
        // The web RPC consumes the requested IDs. The caller owns every returned row.
        const rows = (await rpc.getNotesById([note.id()])).map(own);
        signal.throwIfAborted();
        if (rows.length !== 1 || own(rows[0].noteId).toString() !== terms.noteId) {
          throw new PilotError('The input note could not be authenticated.');
        }
        const proof = own(rows[0].inclusionProof);
        await verifyPrivateInclusion(rpc, terms.noteId, proof, undefined, () => signal.throwIfAborted());
        signal.throwIfAborted();
        if ((await storeAuthenticatedNote(client, note, proof, signal)).status !== 'imported') {
          throw new PilotError('The input note could not be authenticated.');
        }
      }
      const noteIds = [terms.noteId];
      const notes = [noteToBase64(note)];
      signal.throwIfAborted();
      built = await buildConsumeNotesTransactionRequestFromNotes(client, [note], options);
      metadata = { proposalType: 'consume_notes', description: 'Consume 1 note(s)', noteIds,
        metadataVersion: CONSUME_NOTES_METADATA_VERSION_V2, notes };
      wire = { proposalType: 'consume_notes', description: metadata.description, noteIds,
        consumeNotesMetadataVersion: metadata.metadataVersion, consumeNotesNotes: notes };
    }
    own(built.request);
    own(built.salt);
    signal.throwIfAborted();
    const summary = own(await reportMissingFee(executeForSummaryAtTip(client, accountId, built.request)));
    signal.throwIfAborted();
    const boundBlockNum = signedSummaryAnchor(summary).block;
    if (metadata.proposalType === 'p2id' && metadata.reclaimHeight !== undefined) {
      validateReclaimAtBlock(metadata.reclaimHeight, boundBlockNum);
    }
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
      noteFile = expectedPrivateP2id(built.request, summary, boundBlockNum);
    }
    return { proposal, baseCommitment, metadata: guardianMetadata, published: false, noteFile };
  } finally { scope.close(); }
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

/** Reopen a maker approval by verifying the selected wallet's stored signature on this exact summary. */
export async function readMakerApproval(draft: ReviewedProposal, delta: DeltaObject, signer: Signer): Promise<Proposal> {
  const [entry, extra] = storedApprovals(draft, delta);
  const signed = entry?.signature;
  if (!entry || extra || entry.signerId.toLowerCase() !== signer.commitment.toLowerCase() ||
      signed?.scheme !== 'ecdsa' || !signed.publicKey || !signer.publicKey ||
      signed.messageFormat !== signer.proposalMessageFormat) {
    throw new PilotError('Guardian does not hold this wallet’s approval for the saved transaction.');
  }
  const hash = draft.proposal.id as Hex;
  const signature = EcdsaFormat.normalizeRecoveryByte(signed.signature) as Hex;
  // Guardian 0.20 EIP-712 covers the Miden summary word in its serialized byte order.
  const recovered = signed.messageFormat === 'eip712'
    ? await recoverPublicKey({ hash: hashTypedData({ domain: { name: 'Miden Transaction', version: '1' },
      primaryType: 'MidenTransaction', types: { MidenTransaction: [{ name: 'txSummaryHash', type: 'bytes32' }] },
      message: { txSummaryHash: hash } }), signature })
    : EcdsaFormat.recoverCompressedPublicKeyHex(hexToBytes(hash), hexToBytes(signature));
  const key = EcdsaFormat.compressPublicKey(signer.publicKey).toLowerCase();
  if (EcdsaFormat.compressPublicKey(recovered).toLowerCase() !== key || EcdsaFormat.compressPublicKey(signed.publicKey).toLowerCase() !== key) {
    throw new PilotError('The saved approval does not verify for this wallet and transaction.');
  }
  return { ...draft.proposal, status: 'ready', signatures: [entry] };
}

function inconclusiveResponse(error: unknown): boolean {
  if (error instanceof PilotError || (error instanceof Error && error.name === 'AbortError')) return false;
  if (!(error instanceof GuardianHttpError)) return true;
  if (error.code) {
    return error.code === 'network_error' || error.code === 'rpc_unavailable' || error.code === 'storage_error' ||
      error.code === 'account_data_unavailable' || error.code === 'data_unavailable';
  }
  return error.status >= 500 || error.status === 408;
}

/** A read can leave an earlier signed write unresolved. Policy, account and session refusals keep their own errors. */
export function approvalReadError(draft: ReviewedProposal, error: unknown, unsigned?: string,
  read: 'service' | 'nullifier' = 'service'): unknown {
  const limited = error instanceof GuardianHttpError && error.status === 429 && error.isRetryable() &&
    (error.code === null || error.code === 'rate_limit_exceeded');
  const outage = isNetworkUnavailable(error);
  if (!limited && !outage && !inconclusiveResponse(error)) return error;
  if (draft.publicationUnknown) return new ApprovalPublicationError(draft.proposal.id, error);
  // Only service reads before the first wallet prompt can release a fresh reservation.
  // A nullifier lookup has typed validation errors. The native RPC can discard HTTP status on a failed read.
  if (unsigned && (read === 'nullifier' || outage || error instanceof GuardianHttpError || isLikelyNetworkError(error) ||
      (error instanceof TypeError && error.message === 'fetch failed'))) {
    return new ReviewPreflightError('review_service_unavailable', unsigned, error);
  }
  return error;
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
    try { await account.signProposalOffline(proposal.id); }
    catch (error) {
      check();
      // Only a refusal of this fresh, offline approval rules out an earlier Guardian write.
      // Session authentication and retries may be refused after the spending signature reached Guardian.
      if (error instanceof WalletPromptRefusedError) {
        if (isFreshProposal(draft)) throw new SpendingSignatureRejectedError(proposal.id, error.cause);
        throw error.cause;
      }
      throw error;
    }
    check();
    draft.signed = account.listProposals().find(item => item.id === proposal.id);
  }
  const signed = draft.signed;
  const approval = signed?.signatures.find(mine);
  if (!signed || !approval) throw new PilotError('The wallet approval for this review is unavailable.');
  const { signerId: approvedBy, signature } = approval;
  function recorded(delta: DeltaObject) {
    if (!hasApproval(draft, delta, signerId, signature)) return false;
    draft.publicationUnknown = false;
    return true;
  }
  if (retrying) {
    let stored: DeltaObject | undefined;
    try { stored = await get(); }
    catch (error) {
      check();
      if (!(error instanceof GuardianHttpError) || error.code !== 'proposal_not_found') throw approvalReadError(draft, error);
    }
    check();
    if (stored && recorded(stored)) return signed;
    draft.published = Boolean(stored);
  }

  // Only an attempted write can create this uncertainty. Resolve it by reading the original proposal.
  const recoverWrite = async (error: unknown): Promise<Proposal> => {
    check();
    if (!inconclusiveResponse(error) && !(error instanceof GuardianHttpError && error.code === 'proposal_already_signed')) {
      // A rate limit rejects this delivery before processing it. It says nothing about a previous delivery.
      throw approvalReadError(draft, error);
    }
    draft.publicationUnknown = true;
    let response: DeltaObject;
    try { response = await get(); }
    catch (readError) {
      check();
      if (!(readError instanceof GuardianHttpError && readError.code === 'proposal_not_found') && !inconclusiveResponse(readError)) {
        throw approvalReadError(draft, readError);
      }
      throw new ApprovalPublicationError(proposal.id, error);
    }
    check();
    if (!recorded(response)) throw new ApprovalPublicationError(proposal.id, error);
    return signed;
  };

  // A wallet prompt or the recovery read above may have outlived the approved account state.
  await validateState();
  check();
  if (!draft.published) {
    let pushed;
    try {
      pushed = await guardian.pushDeltaProposal({ accountId: proposal.accountId, nonce: proposal.nonce, deltaPayload: {
        baseCommitment: draft.baseCommitment, metadata: draft.metadata, txSummary: { data: proposal.txSummary },
        signatures: [{ signerId: approvedBy, signature }],
      } });
    } catch (error) { return recoverWrite(error); }
    check();
    if (pushed.commitment !== proposal.id) throw new PilotError('Guardian returned another proposal ID.');
    if (recorded(pushed.delta)) return signed;
    // A duplicate POST can return an unsigned draft. Recheck before relaying the retained signature.
    draft.published = true;
    await validateState();
  }
  check();
  let response: DeltaObject;
  try { response = await guardian.signDeltaProposal({ accountId: proposal.accountId, commitment: proposal.id, signature }); }
  catch (error) { return recoverWrite(error); }
  check();
  if (!recorded(response)) throw new PilotError('Guardian did not record the wallet approval.');
  return signed;
}
