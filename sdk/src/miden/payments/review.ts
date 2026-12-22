import { summaryApprovalExpirationBlockNum } from '@openzeppelin/miden-multisig-client';
import { sessionSignal } from '../../lifetime.ts';
import { readBalance } from '../account/assets.ts';
import { testnetAddress } from '../address.ts';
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

export function reviewPayment(io: Preparation, intent: RecallableSendIntent, reusePendingProposal: boolean, caller?: AbortSignal): Promise<RecallableSendReview>;
export function reviewPayment(io: Preparation, intent: RecallIntent, reusePendingProposal: boolean, caller?: AbortSignal): Promise<RecallReview>;
export function reviewPayment(io: Preparation, intent: PrivateClaimIntent, reusePendingProposal: boolean, caller?: AbortSignal): Promise<PrivateFungibleClaimReview>;
export function reviewPayment(io: Preparation, intent: NonFungibleClaimIntent, reusePendingProposal: boolean, caller?: AbortSignal): Promise<PrivateNonFungibleClaimReview>;
export function reviewPayment(io: Preparation, intent: PaymentIntent, reusePendingProposal?: boolean, caller?: AbortSignal): Promise<Review>;
export async function reviewPayment(io: Preparation, intent: PaymentIntent | PrivateClaimIntent | NonFungibleClaimIntent | RecallIntent, reusePendingProposal?: boolean, caller?: AbortSignal):
  Promise<Review | RecallableSendReview | RecallReview | PrivateFungibleClaimReview | PrivateNonFungibleClaimReview> {
  const signal = sessionSignal(io.authority.signal, caller);
  io.check(signal);
  return io.accountState.withReadyAccount(signal, async ({ nonce, local, localCommitment }) => {
    const balance = (id: string) => readBalance(local, id);
    if (intent.kind === 'send' && intent.amount > balance(intent.faucetId)) throw new InsufficientBalanceError('asset', 'Insufficient balance.');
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
      if (balance(io.tokenId) + nativeChange < fee) throw new InsufficientBalanceError('fee', 'Insufficient native balance to pay the transaction fee.');
      const expiresAt = summaryApprovalExpirationBlockNum(summary);
      const bound = signedSummaryAnchor(summary).block;
      const common = { id: proposal.id, fee, feeFaucetId: io.tokenId, expiresAt, operation: operationFor(io, proposal, bound, expiresAt) };
      let file: PrivateNoteFile | undefined;
      let review: Review | RecallableSendReview | RecallReview | PrivateFungibleClaimReview | PrivateNonFungibleClaimReview;
      if ('recall' in intent) {
        const { recipientId, reclaimAtBlock, faucetId, amount, txId, block } = intent.recall;
        if (bound < reclaimAtBlock || expiresAt === undefined) throw new PilotError('The proposal is outside the recovery window.');
        review = Object.freeze({ ...common, kind: 'recall', visibility: 'public', expiresAt, noteId,
          senderId: io.id, recipientId, reclaimAtBlock, faucetId, amount, funding: Object.freeze({ txId, block }) });
      } else if (intent.kind === 'claim') {
        review = intent.authenticated
          ? Object.freeze({ ...common, kind: 'claim', visibility: 'private', noteId, senderId: intent.authenticated.senderId,
            recipientId: io.id, ...('asset' in intent ? { asset: intent.asset } : { assets: intent.assets }) })
          : Object.freeze({ ...common, kind: 'claim', visibility: intent.note.visibility, noteId,
            faucetId: intent.note.faucetId, amount: intent.note.amount });
      } else {
        const { faucetId, amount } = intent;
        const payment = { ...common, kind: 'send' as const, recipient: testnetAddress(intent.recipient), faucetId, amount };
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
            file = { proposalId: proposal.id, noteId, senderId: io.id, recipientId: intent.recipient, faucetId, amount, bytes };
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
