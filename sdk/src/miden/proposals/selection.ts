import { TransactionSummary, type MidenClient, type RpcClient } from '@miden-sdk/miden-sdk';
import {
  GuardianHttpError, type GuardianHttpClient, type ProposalMetadata as GuardianProposalMetadata, type Signer,
} from '@openzeppelin/guardian-client';
import {
  buildConsumeNotesTransactionRequestFromNotes, executeForSummaryAtTip, summaryApprovalExpirationBlockNum,
  summarySalt, type Multisig, type Proposal,
} from '@openzeppelin/miden-multisig-client';
import { canonicalWord } from '../address.ts';
import { AccountConflictError, PilotError } from '../errors.ts';
import { buildLocalProposal, type ReviewedProposal } from './local.ts';
import { nativeHandleScope, withNativeHandles } from '../native-handles.ts';
import type { VerifiedClaimInput } from '../notes/private.ts';
import type { FungibleAmount, FungibleNoteToClaim, NonFungibleAsset } from '../account/types.ts';
import type { SavePrivateNoteFile } from '../notes/types.ts';
import type { SwapOfferFiles, SwapOfferOptions } from '../swaps/types.ts';
import type { VerifiedSwapOffer } from '../swaps/offer.ts';
import { signedSummaryAnchor } from '../transactions/id.ts';
import { reportMissingFee } from '../transactions/missing-fee.ts';

type AuthenticatedClaim = { kind: 'claim'; note: { id: string }; authenticated: VerifiedClaimInput };
export type PrivateClaimIntent = AuthenticatedClaim & { assets: readonly FungibleAmount[]; requireV2: boolean };
export type NonFungibleClaimIntent = AuthenticatedClaim & { asset: NonFungibleAsset; requireV2: true };
export type RecallIntent = AuthenticatedClaim & {
  assets: readonly FungibleAmount[];
  requireV2: true;
  recall: { recipientId: string; reclaimAtBlock: number; txId: string; block: number; faucetId: string; amount: bigint };
};
export type PaymentIntent = ({ kind: 'send'; recipient: string; amount: bigint; faucetId: string } & (
  { visibility: 'public'; reclaimAtBlock?: number } | { visibility: 'private'; reclaimAtBlock?: never; saveNoteFile?: SavePrivateNoteFile }
)) |
  { kind: 'claim'; note: FungibleNoteToClaim; authenticated?: undefined };
export type RecallableSendIntent = Extract<PaymentIntent, { kind: 'send'; visibility: 'public' }> & { reclaimAtBlock: number };
export type StandardIntent = PaymentIntent | PrivateClaimIntent | NonFungibleClaimIntent | RecallIntent | { kind: 'swap-fill'; offer: VerifiedSwapOffer };
export type MakerSource = { restored: true } | { restored: false; saveOfferFiles: SwapOfferOptions['saveOfferFiles'] };
type MakerIntent = { kind: 'swap-offer'; requestBytes: Uint8Array; files: SwapOfferFiles } & MakerSource;
export type PrivateSendIntent = {
  kind: 'private-send'; rawProposalType: 'private_fungible_send' | 'private_non_fungible_send'; requestBytes: Uint8Array;
} & ({ restored: true } | { restored: false; saveNoteFile?: (signal: AbortSignal) => Promise<void> });
export type Intent = StandardIntent | MakerIntent | PrivateSendIntent;

function summaryFrom(data: string): TransactionSummary {
  return TransactionSummary.deserialize(Uint8Array.from(atob(data), char => char.charCodeAt(0)));
}

type IntentMetadata = Pick<GuardianProposalMetadata, 'proposalType' | 'noteIds' | 'consumeNotesMetadataVersion' |
  'consumeNotesNotes' | 'recipientId' | 'amount' | 'faucetId' | 'noteType' | 'reclaimHeight' | 'timelockHeight'> &
  { metadataVersion?: number; notes?: string[]; rawProposalType?: string };

const PRIVATE_CLAIM_RECIPE_ERROR = 'This proposal must include the authenticated private note in Guardian v2 format.';

function compareMetadata(meta: IntentMetadata | undefined, intent: Intent, wire: boolean): 'other' | 'match' | 'incompatible-claim' {
  if (!meta) return 'other';
  if ('requestBytes' in intent) {
    const name = intent.kind === 'swap-offer' ? 'swap_offer' : intent.rawProposalType;
    return meta.proposalType === 'custom' && meta.rawProposalType === name ? 'match' : 'other';
  }
  if (intent.kind === 'send') {
    const same = meta.proposalType === 'p2id' && meta.recipientId === intent.recipient && meta.faucetId === intent.faucetId &&
      meta.amount === intent.amount.toString() && (meta.noteType ?? 'public') === intent.visibility &&
      meta.reclaimHeight === intent.reclaimAtBlock && meta.timelockHeight === undefined;
    return same ? 'match' : 'other';
  }
  const id = intent.kind === 'swap-fill' ? intent.offer.noteId : intent.note.id;
  if (meta.proposalType !== 'consume_notes' || meta.noteIds?.length !== 1 || meta.noteIds[0] !== id) return 'other';
  const version = wire ? meta.consumeNotesMetadataVersion : meta.metadataVersion;
  if (intent.kind === 'claim' && intent.authenticated && intent.requireV2) {
    const notes = wire ? meta.consumeNotesNotes : meta.notes;
    if (version !== 2 || !Array.isArray(notes) || notes.length !== 1 || notes[0] !== intent.authenticated.serializedNote) {
      return 'incompatible-claim';
    }
  }
  return intent.kind === 'swap-fill' && version !== 2 ? 'other' : 'match';
}

/** A targeted proposal read must still describe the exact input selected from the listing. */
export function matchesIntent(meta: IntentMetadata | undefined, intent: Intent, wire = false): boolean {
  const result = compareMetadata(meta, intent, wire);
  if (result === 'incompatible-claim') throw new PilotError(PRIVATE_CLAIM_RECIPE_ERROR);
  return result === 'match';
}

interface ProposalSource {
  client: MidenClient;
  guardian: GuardianHttpClient;
  account: Multisig;
  rpc: RpcClient;
  signer: Signer;
  signal: AbortSignal;
  check: () => void;
}

async function loadMatchingProposal(
  { guardian, account, check }: ProposalSource, id: string, nonce: number, txSummary: string,
  baseCommitment: string, intent: StandardIntent,
): Promise<Proposal> {
  if (intent.kind === 'claim' && intent.authenticated && intent.requireV2) {
    // Guardian's export can return cached metadata. Verify the current wire recipe independently before import.
    const held = await guardian.getDeltaProposal(account.accountId, id);
    check();
    if (held.accountId !== account.accountId || held.nonce !== nonce || canonicalWord(held.prevCommitment) !== baseCommitment ||
        held.deltaPayload.txSummary.data !== txSummary || !matchesIntent(held.deltaPayload.metadata, intent, true)) {
      throw new PilotError('The stored proposal differs from the selected transaction.');
    }
  }
  const stored = await account.exportProposal(id);
  check();
  if (stored.commitment !== id || stored.accountId !== account.accountId || stored.nonce !== nonce ||
      stored.txSummaryBase64 !== txSummary || !matchesIntent(stored.metadata, intent)) {
    throw new PilotError('The stored proposal differs from the selected transaction.');
  }
  // importProposal verifies and caches just this request before signProposal is allowed to see it.
  return reportMissingFee(account.importProposal(JSON.stringify(stored)));
}

export function busyReview(retained: boolean) {
  const error = new AccountConflictError('account_busy');
  error.message = retained
    ? 'Resume the signed approval or explicitly cancel its review before preparing another operation.'
    : 'Finish or cancel the open review before preparing another operation.';
  return error;
}

export async function selectProposal(
  source: ProposalSource, intent: StandardIntent, nonce: number, baseCommitment: string, reusePendingProposal: boolean,
  retainedId?: string,
) {
  const { client, guardian, account, rpc, signer, signal, check } = source;
  const height = await client.getSyncHeight();
  check();
  // Guardian's account-wide sync verifies every draft, which can import unrelated private notes via RPC.
  // Filter the listing locally before running the targeted import needed to recover an earlier proposal.
  let draft: ReviewedProposal | undefined;
  let incompatibleClaim = false;
  const candidates = reusePendingProposal ? await guardian.getDeltaProposals(account.accountId) : [];
  check();
  for (const delta of candidates) {
    const metadata = delta.deltaPayload.metadata;
    if (!metadata || delta.accountId !== account.accountId || delta.nonce !== nonce + 1 ||
        canonicalWord(delta.prevCommitment) !== baseCommitment) continue;
    const matching = compareMetadata(metadata, intent, true);
    if (matching === 'other') continue;
    if (matching === 'incompatible-claim') {
      incompatibleClaim = true;
      continue;
    }
    const data = delta.deltaPayload.txSummary.data;
    const id = withNativeHandles(own => {
      const candidate = own(summaryFrom(data));
      const expiry = summaryApprovalExpirationBlockNum(candidate);
      if ((expiry ?? Infinity) <= height + 2 ||
          (intent.kind === 'swap-fill' && (expiry === undefined || expiry > signedSummaryAnchor(candidate).block + 32))) return;
      return own(candidate.toCommitment()).toHex();
    });
    if (!id || (retainedId && retainedId !== id)) continue;
    try {
      const proposal = await loadMatchingProposal(source, id, delta.nonce, data, baseCommitment, intent);
      draft = { proposal, metadata, baseCommitment, published: true };
      break;
    } catch (error) {
      check();
      if (intent.kind === 'claim' && intent.authenticated && intent.requireV2) throw error;
      if (!(error instanceof GuardianHttpError) || error.code !== 'proposal_not_found') throw error;
    }
  }
  check();
  if (!draft && incompatibleClaim) throw new PilotError(PRIVATE_CLAIM_RECIPE_ERROR);
  if (!draft && retainedId) throw busyReview(true);
  draft ??= await buildLocalProposal(client, rpc, account, signer, nonce + 1, baseCommitment,
    intent.kind === 'send' ? intent : { noteId: intent.kind === 'swap-fill' ? intent.offer.noteId : intent.note.id }, signal);
  const { proposal } = draft;
  const summary = summaryFrom(proposal.txSummary);
  try {
    if (proposal.nonce !== nonce + 1 || proposal.accountId !== account.accountId ||
        withNativeHandles(own => own(summary.toCommitment()).toHex()) !== proposal.id || !matchesIntent(proposal.metadata, intent)) {
      throw new PilotError('Guardian returned a different proposal for this transaction.');
    }
    check();
    return { draft, summary };
  } catch (error) {
    summary.free?.();
    throw error;
  }
}

/** Re-execute the exact authenticated input using the expiry, salt and bound block of the proposed summary. */
export async function verifyInputProposal(
  client: MidenClient, signer: Signer, noteId: string, proposal: Proposal, summary: TransactionSummary, check: () => void,
) {
  const expiresAt = summaryApprovalExpirationBlockNum(summary);
  const boundBlockNum = signedSummaryAnchor(summary).block;
  if (expiresAt === undefined || expiresAt <= boundBlockNum || expiresAt > boundBlockNum + 32) {
    throw new PilotError('The approval has an unexpected expiry.');
  }
  const scope = nativeHandleScope(), { own } = scope;
  try {
    const record = await client.notes.get(noteId);
    if (record) own(record);
    check();
    if (!record?.isAuthenticated() || record.isConsumed()) throw new PilotError('The reviewed input note is no longer available.');
    const { request } = await buildConsumeNotesTransactionRequestFromNotes(client, [own(record.toNote())], {
      accountId: proposal.accountId, salt: own(summarySalt(summary)), boundBlockNum, approvalExpirationDelta: expiresAt - boundBlockNum,
      transactionExpirationDelta: summary.expirationDelta() || undefined, signatureScheme: signer.scheme,
    });
    own(request);
    check();
    const rebuilt = own(await executeForSummaryAtTip(client, proposal.accountId, request));
    check();
    if (own(rebuilt.toCommitment()).toHex() !== proposal.id) throw new PilotError('The signed commitment differs from the local execution.');
    return { boundBlockNum, expiresAt };
  } finally { scope.close(); }
}
