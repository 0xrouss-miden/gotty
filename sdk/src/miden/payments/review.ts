import type { Account, TransactionSummary } from '@miden-sdk/miden-sdk';
import { recordScope } from '../deployment.ts';
import { summaryApprovalExpirationBlockNum } from '@openzeppelin/miden-multisig-client';
import { sessionSignal } from '../../lifetime.ts';
import { readBalance } from '../account/assets.ts';
import { networkAddress } from '../address.ts';
import { InsufficientBalanceError, PilotError } from '../errors.ts';
import { validateReclaimAtBlock, verifyRecallableFundingOutput } from '../notes/recallable.ts';
import type { PrivateFungibleClaimReview, PrivateNonFungibleClaimReview, PrivateNoteFile } from '../notes/types.ts';
import { pendingPrivateP2idFile } from '../proposals/local.ts';
import { operationFor, proposalFor, type Preparation } from '../proposals/preparation.ts';
import {
  verifyInputProposal, type NonFungibleClaimIntent, type PaymentIntent, type PrivateClaimIntent, type RecallIntent,
  type RecallableSendIntent,
} from '../proposals/selection.ts';
import { verifyPaymentAccount } from '../transactions/account-effects.ts';
import { signedSummaryAnchor } from '../transactions/id.ts';
import { requireFullOutput } from '../transactions/private-output.ts';
import { reviewFungibleEffects, reviewNonFungibleClaimEffects } from '../transactions/vault-effects.ts';
import type { RecallReview, RecallableSendReview, Review } from './types.ts';

type ReviewIntent = PaymentIntent | PrivateClaimIntent | NonFungibleClaimIntent | RecallIntent;
type PaymentReview = Review | RecallableSendReview | RecallReview | PrivateFungibleClaimReview | PrivateNonFungibleClaimReview;

// Include the native asset debit or credit from this operation before checking the fee.
function verifyPaymentFee(io: Preparation, local: Account, summary: TransactionSummary, intent: ReviewIntent, noteId: string) {
  verifyPaymentAccount(summary, local, intent.kind);
  let nativeChange = 0n, fee: bigint;
  if ('asset' in intent) {
    fee = reviewNonFungibleClaimEffects(summary, { accountId: io.id, feeFaucetId: io.tokenId,
      inputId: noteId, inclusion: intent.authenticated.inclusion, asset: intent.asset });
  } else {
    const changes: readonly (readonly [string, bigint])[] = intent.kind === 'send' ? [[intent.faucetId, -intent.amount]]
      : (intent.authenticated ? intent.assets : [intent.note]).map(asset => [asset.faucetId, asset.amount] as const);
    fee = reviewFungibleEffects(summary, { accountId: io.id, feeFaucetId: io.tokenId, changes,
      inputId: intent.kind === 'claim' ? noteId : undefined, outputId: intent.kind === 'send' ? noteId : undefined,
      inclusion: intent.kind === 'claim' ? intent.authenticated?.inclusion : undefined });
    nativeChange = changes.find(([id]) => id === io.tokenId)?.[1] ?? 0n;
  }
  if (readBalance(local, io.tokenId) + nativeChange < fee) throw new InsufficientBalanceError('fee', 'Insufficient native balance to pay the transaction fee.');
  return fee;
}

function claimReview(common: Pick<Review, 'id' | 'fee' | 'feeFaucetId' | 'expiresAt' | 'operation'>,
  intent: Extract<ReviewIntent, { kind: 'claim' }>): PaymentReview {
  const { operation: { accountId, scanFrom }, expiresAt } = common;
  const noteId = intent.note.id;
  if ('recall' in intent) {
    const { recipientId, reclaimAtBlock, faucetId, amount, txId, block } = intent.recall;
    if (scanFrom < reclaimAtBlock || expiresAt === undefined) throw new PilotError('The proposal is outside the recovery window.');
    return Object.freeze({ ...common, kind: 'recall', visibility: 'public', expiresAt, noteId,
      senderId: accountId, recipientId, reclaimAtBlock, faucetId, amount, funding: Object.freeze({ txId, block }) });
  }
  if (intent.authenticated) {
    return Object.freeze({ ...common, kind: 'claim', visibility: 'private', noteId, senderId: intent.authenticated.senderId,
      recipientId: accountId, ...('asset' in intent ? { asset: intent.asset } : { assets: intent.assets }) });
  }
  return Object.freeze({ ...common, kind: 'claim', visibility: intent.note.visibility, noteId,
    faucetId: intent.note.faucetId, amount: intent.note.amount });
}

export function reviewPayment(io: Preparation, intent: RecallableSendIntent, reusePendingProposal: boolean, caller?: AbortSignal): Promise<RecallableSendReview>;
export function reviewPayment(io: Preparation, intent: RecallIntent, reusePendingProposal: boolean, caller?: AbortSignal): Promise<RecallReview>;
export function reviewPayment(io: Preparation, intent: PrivateClaimIntent, reusePendingProposal: boolean, caller?: AbortSignal): Promise<PrivateFungibleClaimReview>;
export function reviewPayment(io: Preparation, intent: NonFungibleClaimIntent, reusePendingProposal: boolean, caller?: AbortSignal): Promise<PrivateNonFungibleClaimReview>;
export function reviewPayment(io: Preparation, intent: PaymentIntent, reusePendingProposal?: boolean, caller?: AbortSignal): Promise<Review>;
export async function reviewPayment(io: Preparation, intent: ReviewIntent, reusePendingProposal?: boolean, caller?: AbortSignal): Promise<PaymentReview> {
  const signal = sessionSignal(io.authority.signal, caller);
  io.check(signal);
  return io.accountState.withReadyAccount(signal, async ({ nonce, local, localCommitment }) => {
    if (intent.kind === 'send' && intent.amount > readBalance(local, intent.faucetId)) throw new InsufficientBalanceError('asset', 'Insufficient balance.');
    const { draft, summary } = await proposalFor(io, intent, nonce, localCommitment, reusePendingProposal, signal);
    try {
      io.check(signal);
      const { proposal } = draft;
      const noteId = intent.kind !== 'send' ? intent.note.id : intent.reclaimAtBlock !== undefined
        ? verifyRecallableFundingOutput(summary, { senderId: io.id, recipientId: intent.recipient, faucetId: intent.faucetId,
          amount: intent.amount, reclaimAtBlock: intent.reclaimAtBlock }) : await io.account.getP2idNoteId(proposal);
      io.check(signal);
      if (intent.kind === 'claim' && intent.authenticated) {
        await verifyInputProposal(io.client, io.authority.signer, noteId, proposal, summary, () => io.check(signal));
        io.check(signal);
      }
      const fee = verifyPaymentFee(io, local, summary, intent, noteId);
      const expiresAt = summaryApprovalExpirationBlockNum(summary);
      const bound = signedSummaryAnchor(summary).block;
      const common = { id: proposal.id, fee, feeFaucetId: io.tokenId, expiresAt, operation: operationFor(io, proposal, bound, expiresAt) };
      let file: PrivateNoteFile | undefined;
      let review: PaymentReview;
      if (intent.kind === 'claim') {
        review = claimReview(common, intent);
      } else {
        const { faucetId, amount } = intent;
        const payment = { ...common, kind: 'send' as const, recipient: networkAddress(intent.recipient, io.config.network), faucetId, amount };
        if (intent.reclaimAtBlock !== undefined) {
          validateReclaimAtBlock(intent.reclaimAtBlock, bound);
          if (expiresAt === undefined) throw new PilotError('The recallable payment must have a signed approval expiry.');
          review = Object.freeze({ ...payment, visibility: 'public', expiresAt, noteId, senderId: io.id,
            recipientId: intent.recipient, reclaimAtBlock: intent.reclaimAtBlock });
        } else if (intent.visibility === 'private') {
          if (draft.noteFile && draft.noteFile.id !== noteId) throw new PilotError('The private note file has a different ID.');
          if (intent.saveNoteFile) {
            const bytes = draft.noteFile?.bytes ?? (caller
              ? await pendingPrivateP2idFile(io.client, io.id, intent, summary, noteId, signal)
              : Uint8Array.from(await io.account.exportP2idNoteToBytes(proposal)));
            file = { ...recordScope(io.config.network), proposalId: proposal.id, noteId, senderId: io.id, recipientId: intent.recipient, faucetId, amount, bytes };
          } else requireFullOutput(summary, noteId);
          review = Object.freeze({ ...payment, visibility: 'private', noteId });
        } else {
          review = Object.freeze({ ...payment, visibility: 'public' });
        }
      }
      io.check(signal);
      io.approvals.stage({ draft, review, intent, file }, caller);
      return review;
    } finally { summary.free?.(); }
  });
}
