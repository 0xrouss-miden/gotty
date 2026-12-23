import type {
  AccountSnapshot, MidenSession, OperationHandle, OperationStatus, PrivateFungibleClaimDisclosure, PrivateFungibleClaimReview,
  PrivateFungibleSendDisclosure, PrivateFungibleSendReview, PrivateNonFungibleClaimDisclosure, PrivateNonFungibleClaimReview,
  PrivateNonFungibleSendDisclosure, PrivateNonFungibleSendReview, PrivateNoteDisclosure, ProvingMode, Receipt, Review,
  SwapFillDisclosure, SwapFillReview, SwapOfferDisclosure, SwapOfferFiles, SwapOfferReview,
} from '@gotty/miden';
import type { createPaymentJournal } from '@gotty/miden/dapp';
import { formatAmount } from '@gotty/miden/miden/amount';
import type { SendBackup } from '../fungibleSendBackup';
import type { RecallJournal } from '../recallablePaymentRecord';
import type { BackupPrompt, CheckedReturn, ReturnDisclosure } from '../SwapMaker';
import type { StoredSwap } from './swapCheckpoint';

export type PrivateSendReview = PrivateFungibleSendReview | PrivateNonFungibleSendReview;
export type PanelReview = Review | PrivateFungibleClaimReview | PrivateNonFungibleClaimReview | PrivateSendReview | SwapFillReview | SwapOfferReview;
type SwapKind = SwapFillReview['kind'] | SwapOfferReview['kind'];
export const isSwap = (review: PanelReview): review is SwapFillReview | SwapOfferReview => review.kind === 'swap-fill' || review.kind === 'swap-offer';
type Disclosure = PrivateNoteDisclosure<ProvingMode> | PrivateFungibleClaimDisclosure<ProvingMode>
  | PrivateNonFungibleClaimDisclosure<ProvingMode> | PrivateFungibleSendDisclosure<ProvingMode>
  | PrivateNonFungibleSendDisclosure<ProvingMode> | SwapFillDisclosure<ProvingMode> | SwapOfferDisclosure<ProvingMode> | ReturnDisclosure;
export type ConfirmDisclosure = (disclosure: Disclosure, signal: AbortSignal) => Promise<boolean>;
export type TrackedOperation = { handle: OperationHandle; receipt?: Receipt };

export type Binding = {
  lifetime: AbortController;
  recallJournal?: RecallJournal;
  session?: MidenSession<ProvingMode>;
  busy: boolean;
  recoveryFile?: File;
  payment?: TrackedOperation;
  privateClaim?: OperationHandle;
  privateSend?: PrivateSendReview;
  claimHandles?: OperationHandle[];
  transfers?: OperationHandle[];
  originalOperations?: OperationHandle[];
  checkoutProposals?: Map<string, number>;
  swapProposalId?: string;
  swapKind?: SwapKind;
  savedMaker?: SwapOfferFiles;
  previousSwapId?: string;
};
export type View = {
  latestSend?: SendBackup;
  transfers?: OperationHandle[];
  transferReadFailed?: boolean;
  claimHandles?: OperationHandle[];
  originalOperations?: OperationHandle[];
  makerOperation?: OperationHandle;
  makerError?: string;
  checkoutOpen?: boolean;
  checkoutJournal?: ReturnType<typeof createPaymentJournal>;
  session?: MidenSession<ProvingMode>;
  snapshot?: AccountSnapshot;
  review?: PanelReview;
  signedReviewId?: string;
  restoredApprovalId?: string;
  consent?: { disclosure: Disclosure; restoring?: boolean; decide(accept: boolean): void };
  picker?: { ids: readonly string[]; choose(id: string): void };
  stage?: string;
  error?: string;
  checkStatus?: boolean;
  unresolvedProposal?: string;
  leaving?: boolean;
  restoredSwap?: 'saved' | OperationStatus['status'];
  swapReceipt?: Receipt;
  swapRejected?: boolean;
  replacement?: StoredSwap;
  swapKind?: SwapKind;
  backupPrompt?: BackupPrompt;
  savedMaker?: SwapOfferFiles;
  checkedReturn?: CheckedReturn;
  restoredCreation?: { id: string; status: OperationStatus['status'] };
  returnClaim?: { noteId: string; proposalId: string };
};

/** The wallet already signed the open review. Only that same approval can continue. */
export const resumesApproval = ({ review, signedReviewId }: View) => Boolean(review && review.id === signedReviewId);
export const units = (amount: bigint) => `${formatAmount(amount)} USDCx`;
export const message = (error: unknown) => error instanceof Error ? error.message : 'The wallet request failed.';
