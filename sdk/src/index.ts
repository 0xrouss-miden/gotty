import { connectEvmSigner, type EvmWallet } from './evm.ts';
import { whileActive } from './lifetime.ts';
import type { AccountSelection, MidenNetwork, MidenPilotWallet, NoteFaucets, OperationUpdate, Progress } from './miden/wallet.ts';

export { connectEvmSigner, fromEip1193, fromTypedDataSigner, type Eip1193Provider, type EvmSignerSession, type EvmWallet, type SignTypedData } from './evm.ts';
export { AccountConflictError, AccountSelectionRequiredError, ApprovalPublicationError, GuardianSessionEndedError, PilotError, PrivateClaimUnavailableError, RecallUnavailableError, WalletRequestError } from './miden/errors.ts';
export { formatAmount, parseAmount } from './miden/amount.ts';
export type { AccountAsset, AccountSnapshot, FungibleNoteToClaim, HistoryEntry, HistoryOptions, HistoryPage, MidenNetwork, NoteFaucets, NoteToClaim, OperationHandle, OperationStatus, OperationUpdate, Progress, Receipt, Review, SendOptions, Snapshot, WatchAccountOptions } from './miden/wallet.ts';
export type {
  ConfirmPrivateDisclosure, FungibleAmount, PrivateClaimDisclosure, PrivateClaimOptions, PrivateClaimReview,
  NonFungibleAsset, PrivateNonFungibleClaimDisclosure, PrivateNonFungibleClaimOptions, PrivateNonFungibleClaimReview,
  PrivateFungibleClaimDisclosure, PrivateFungibleClaimOptions, PrivateFungibleClaimReview, PrivateNoteDisclosure, PrivateNoteFile, PrivateNoteImport,
  PrivateFungibleNoteFile, PrivateFungibleSendDisclosure, PrivateFungibleSendOptions, PrivateFungibleSendReview,
  PrivateNonFungibleNoteFile, PrivateNonFungibleSendDisclosure, PrivateNonFungibleSendOptions, PrivateNonFungibleSendReview,
  RestoreSignedPrivateNonFungibleSendOptions, RestoreSignedPrivateFungibleSendOptions, PrivateSendReceipt, PrivateSendReceiptOptions, PublicPaymentOutput, PublicPaymentOutputOptions, SavePrivateNoteFile,
  RestoreSwapOfferOptions, SwapAsset, SwapFillDisclosure, SwapFillOptions, SwapFillReview, SwapOfferDisclosure, SwapOfferFiles,
  SwapOfferOptions, SwapOfferReview,
} from './miden/types.ts';
export type {
  CandidateAbandonmentCheckpoint, CandidateAbandonmentOptions, CandidateAbandonmentRequest, CandidateAbandonmentStatus,
  ExpiredCandidateInspection, ExpiredCandidateReview,
} from './miden/candidate-types.ts';
export type { SwapReturnDisclosure, SwapReturnImport, SwapReturnOptions } from './miden/swap-return-types.ts';
export type { RecallableSendOptions, RecallableSendReview, RecallOptions, RecallReview } from './miden/recall-types.ts';

export const midenTestnet = Object.freeze({
  guardianUrl: 'https://guardian-testnet.openzeppelin.com',
  rpcUrl: 'https://rpc.testnet.miden.io',
  proverUrl: 'https://tx-prover.testnet.miden.io',
  tokenId: 'mtst1apxtmjhlua0s5vt5sg3ymtnyxclasaf0',
  noteTransportUrl: 'https://transport.testnet.miden.io',
});

export type MidenSession = Pick<MidenPilotWallet,
  'id' | 'address' | 'recovered' | 'tokenId' | 'signal' | 'refresh' | 'watchAccount' | 'getFungibleBalances' | 'getHistory' | 'prepareSend' |
  'prepareRecallableSend' | 'prepareRecall' | 'preparePrivateFungibleSend' | 'restoreSignedPrivateFungibleSend' | 'preparePrivateNonFungibleSend' | 'restoreSignedPrivateNonFungibleSend' | 'importPrivateNote' | 'preparePrivateClaim' | 'preparePrivateFungibleClaim' | 'preparePrivateNonFungibleClaim' | 'prepareClaim' | 'prepareSwapFill' | 'prepareSwapOffer' | 'restoreSwapOffer' | 'importSwapReturn' | 'verifySwapOfferCreation' |
  'cancelReview' | 'authorize' | 'resumeSignedApproval' | 'retryProof' | 'retrySubmission' | 'getOperationStatus' | 'inspectExpiredCandidate' | 'requestCandidateAbandonment' | 'getCandidateAbandonment' | 'getPrivateSendReceipt' | 'getPublicPaymentOutput' | 'close'
>;

export interface ConnectMidenOptions extends AccountSelection {
  wallet: EvmWallet;
  signal: AbortSignal;
  network?: MidenNetwork;
  onProgress?: Progress;
  onOperationUpdate?: OperationUpdate;
  noteFaucets?: NoteFaucets;
}

export async function connectMiden({
  wallet, signal, network = midenTestnet, onProgress, onOperationUpdate, accountId, selectAccount, noteFaucets,
}: ConnectMidenOptions): Promise<MidenSession> {
  const config = { ...network };
  const selectedFaucets = typeof noteFaucets === 'string' || noteFaucets === undefined ? noteFaucets : [...noteFaucets];
  const binding = await connectEvmSigner({ wallet, signal });
  try {
    return await whileActive(binding.signal, async () => {
      const { MidenPilotWallet } = await import('./miden/wallet.ts');
      return MidenPilotWallet.open(config, binding.signer, binding.assertActive, onProgress, {
        accountId, selectAccount, signal: binding.signal, onClose: binding.close, onOperationUpdate, noteFaucets: selectedFaucets,
      });
    });
  } catch (error) {
    binding.close();
    throw error;
  }
}
