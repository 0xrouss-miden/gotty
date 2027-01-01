import { bindEvmWallet, walletSelection, type EvmWallet } from './evm.ts';
import type { ReconnectOptions } from './evm/types.ts';
import { whileActive } from './lifetime.ts';
import { PilotError } from './miden/errors.ts';
import { captureRecovery, copyBackup } from './miden/guardian-switch/input.ts';
import type { GuardianSwitchInspection, GuardianSwitchRecovery, GuardianSwitchStatus } from './miden/guardian-switch/types.ts';
import { assertLocalProvingAvailable, readProvingMode, type ProvingMode } from './miden/proving/policy.ts';
import type { AccountSelection, MidenNetwork, MidenPilotWallet, NoteFaucets, OperationUpdate, Progress } from './miden/index.ts';

export {
  connectEvmSigner, fromEip1193, fromTypedDataSigner,
  type Eip1193Provider, type EvmSignerSession, type EvmWallet, type SignTypedData,
} from './evm.ts';
export {
  AccountConflictError, AccountSelectionRequiredError, ApprovalPublicationError, GuardianCompatibilityError,
  GuardianSessionEndedError, GuardianUnavailableError, InsufficientBalanceError, LocalProverUnavailableError, PilotError,
  PrivateClaimUnavailableError, RecallUnavailableError, ReviewCanceledError, ReviewExpiredError, ReviewPreflightError, RpcUnavailableError,
  SpendingSignatureRejectedError, WalletRequestError,
} from './miden/errors.ts';
export { getMidenAsset, type MidenAsset } from './miden/asset-metadata.ts';
export { formatAmount, parseAmount } from './miden/amount.ts';
export type { ProvingMode, ProverDisclosure } from './miden/proving/policy.ts';
export type {
  AccountAsset, AccountSnapshot, FungibleNoteToClaim, HistoryEntry, HistoryOptions, HistoryPage, MidenNetwork,
  NoteFaucets, NoteToClaim, OperationHandle, OperationStatus, OperationUpdate, Progress, Receipt, Review,
  SendOptions, Snapshot, WatchAccountOptions,
} from './miden/index.ts';
export type { FungibleAmount, NonFungibleAsset } from './miden/account/types.ts';
export type {
  ConfirmPrivateDisclosure, PrivateClaimDisclosure, PrivateClaimOptions, PrivateClaimReview, PrivateFungibleClaimDisclosure,
  PrivateFungibleClaimOptions, PrivateFungibleClaimReview, PrivateFungibleNoteFile, PrivateNonFungibleClaimDisclosure,
  PrivateNonFungibleClaimOptions, PrivateNonFungibleClaimReview, PrivateNonFungibleNoteFile, PrivateNoteDisclosure,
  PrivateNoteFile, PrivateNoteImport, SavePrivateNoteFile,
} from './miden/notes/types.ts';
export type {
  PrivateSendReceipt, PrivateSendReceiptOptions, PublicPaymentOutput, PublicPaymentOutputOptions,
} from './miden/operation-recovery/receipts.ts';
export type {
  PrivateFungibleSendDisclosure, PrivateFungibleSendOptions, PrivateFungibleSendReview, PrivateNonFungibleSendDisclosure,
  PrivateNonFungibleSendOptions, PrivateNonFungibleSendReview, RecallOptions, RecallReview, RecallableSendOptions,
  RecallableSendReview, RestoreSignedPrivateFungibleSendOptions, RestoreSignedPrivateNonFungibleSendOptions,
} from './miden/payments/types.ts';
export type {
  RestoreSwapOfferOptions, SwapAsset, SwapFillDisclosure, SwapFillOptions, SwapFillReview, SwapOfferDisclosure,
  SwapOfferFiles, SwapOfferOptions, SwapOfferReview, SwapReturnDisclosure, SwapReturnImport, SwapReturnOptions,
} from './miden/swaps/types.ts';
export type {
  CandidateAbandonmentCheckpoint, CandidateAbandonmentOptions, CandidateAbandonmentRequest, CandidateAbandonmentStatus,
  ExpiredCandidateInspection, ExpiredCandidateReview,
} from './miden/candidate-recovery/index.ts';

export { midenMainnet, midenTestnet } from './miden/profiles.ts';
export type { MidenNetworkName, NetworkScope } from './miden/network.ts';
export type {
  GuardianIdentity, GuardianRegistration, GuardianSwitchCheckpoint, GuardianSwitchInspection, GuardianSwitchOptions,
  GuardianSwitchRecovery, GuardianSwitchReview, GuardianSwitchStatus, GuardianSwitchSubmission,
} from './miden/guardian-switch/types.ts';
export { getPrivateNoteInbox, type PrivateInboxNote } from './miden/notes/inbox.ts';

/** The browser API. Keep provider clients and approval state private to the session. */
export type MidenSession<Mode extends ProvingMode = 'remote'> = Pick<MidenPilotWallet<Mode>,
  | 'id' | 'address' | 'recovered' | 'tokenId' | 'signal' | 'close'
  | 'refresh' | 'watchAccount' | 'getFungibleBalances' | 'getHistory'
  | 'prepareSend' | 'prepareClaim' | 'prepareRecallableSend' | 'prepareRecall'
  | 'preparePrivateFungibleSend' | 'restoreSignedPrivateFungibleSend'
  | 'preparePrivateNonFungibleSend' | 'restoreSignedPrivateNonFungibleSend'
  | 'importPrivateNote' | 'preparePrivateClaim' | 'preparePrivateFungibleClaim' | 'preparePrivateNonFungibleClaim'
  | 'prepareSwapFill' | 'prepareSwapOffer' | 'restoreSwapOffer' | 'importSwapReturn' | 'verifySwapOfferCreation'
  | 'cancelReview' | 'authorize' | 'resumeSignedApproval' | 'retryProof' | 'retrySubmission'
  | 'getOperationStatus' | 'getPrivateSendReceipt' | 'getPrivateNoteFile' | 'deliverPrivateNote' | 'isPrivateNoteClaimed'
  | 'getPublicPaymentOutput'
  | 'inspectExpiredCandidate' | 'requestCandidateAbandonment' | 'getCandidateAbandonment'
> & {
  /** Available on sessions opened with the multi-network SDK. */
  switchGuardian?: MidenPilotWallet<Mode>['switchGuardian'];
  /** Omitted only on older Testnet sessions. */
  readonly network?: import('./miden/network.ts').MidenNetworkName;
  readonly genesisCommitment?: string;
  readonly tokenDecimals?: number;
  /** Sessions predating explicit policy selection use the remote default. */
  readonly proving?: Mode;
};

/** Every session opened by this version exposes its selected policy. */
type ConnectedSession<Mode extends ProvingMode = 'remote'> = MidenSession<Mode> & Pick<MidenPilotWallet<Mode>, 'proving' | 'network' | 'genesisCommitment' | 'tokenDecimals' | 'switchGuardian'>;

// Capture the host's getters before the first await. Custom deployment validation loads only on connection.
async function selectNetwork(input: MidenNetwork) {
  const { network, genesisCommitment, guardianCommitment, guardianUrl, rpcUrl, proverUrl, tokenId, tokenDecimals, noteTransportUrl } = input;
  const { snapshotNetwork } = await import('./miden/network.ts');
  return snapshotNetwork({ network, genesisCommitment, guardianCommitment, guardianUrl, rpcUrl, proverUrl, tokenId, tokenDecimals, noteTransportUrl });
}

/** Validate the public ECDSA Guardian and synced RPC without selecting a wallet or looking up an account. */
export async function checkMidenNetwork(network: MidenNetwork, signal: AbortSignal = new AbortController().signal) {
  signal.throwIfAborted();
  const config = await selectNetwork(network);
  signal.throwIfAborted();
  const { verifyPublicNetwork } = await import('./miden/account/services.ts');
  return verifyPublicNetwork(config, signal);
}

/** Check only the original switch transaction and account commitment. No wallet or Guardian session is required. */
export async function inspectGuardianSwitch({ network, checkpoint, signal = new AbortController().signal }: GuardianSwitchInspection): Promise<GuardianSwitchStatus> {
  signal.throwIfAborted();
  const bytes = copyBackup(checkpoint);
  const config = await selectNetwork(network);
  signal.throwIfAborted();
  const { inspectChange } = await import('./miden/guardian-switch/recovery.ts');
  return inspectChange(config, bytes, signal);
}

interface MidenConnectionOptions extends AccountSelection {
  /** The wallet the user has already selected in the host application. */
  wallet: EvmWallet;
  /** Abort on sign-out, wallet switch or teardown. */
  signal: AbortSignal;
  network?: MidenNetwork;
  /** Ensure the original switched account is opened on the selected Guardian and restore its saved notes. */
  recoverGuardianSwitch?: GuardianSwitchRecovery;
  /** Opt in after host authentication. Use a stable profile ID and a new session ID per login, never a token. */
  reconnect?: ReconnectOptions;
  /** UI notifications are never awaited. Use the signal to cancel or onOperationUpdate to require a save. */
  onProgress?: Progress;
  /** Persist each checkpoint before signing and again before broadcast. Throw to stop the next step. */
  onOperationUpdate?: OperationUpdate;
  noteFaucets?: NoteFaucets;
}
/** Omitting the option uses the configured remote prover. A local-only session requires an explicit selection. */
export type ConnectMidenOptions<Mode extends ProvingMode = 'remote'> = MidenConnectionOptions &
  ('remote' extends Mode ? { proving?: Mode } : { proving: Mode });

/** Open or recover an account on the selected Miden deployment using the existing EVM wallet. Call from a user action. */
export function connectMiden(options: ConnectMidenOptions): Promise<ConnectedSession>;
export function connectMiden<Mode extends ProvingMode>(options: ConnectMidenOptions<Mode> & { proving: Mode }): Promise<ConnectedSession<Mode>>;
export function connectMiden(options: ConnectMidenOptions<ProvingMode>): Promise<ConnectedSession<ProvingMode>>;
export async function connectMiden(options: ConnectMidenOptions<ProvingMode>): Promise<ConnectedSession<ProvingMode>> {
  if (!options || typeof options !== 'object' || Array.isArray(options)) throw new PilotError('Supply the Miden connection options.');
  const proving = readProvingMode(options.proving);
  if (proving === 'local') assertLocalProvingAvailable();
  const { wallet, signal, reconnect: preference, network, onProgress, onOperationUpdate, accountId, selectAccount, noteFaucets } = options;
  const recoverGuardianSwitch = captureRecovery(options.recoverGuardianSwitch);
  const selectedFaucets = typeof noteFaucets === 'string' || noteFaucets === undefined ? noteFaucets : [...noteFaucets];
  signal.throwIfAborted();
  const lifetime = new AbortController();
  const active = AbortSignal.any([signal, lifetime.signal]);
  const selected = walletSelection(wallet);
  const login = preference && { profile: preference.profile, session: preference.session, address: wallet.address };
  const config = network === undefined ? (await import('./miden/profiles.ts')).midenTestnet : await selectNetwork(network);
  active.throwIfAborted();
  // Verify Mainnet before key discovery, with disconnect monitoring already active. A returning wallet
  // with a cached public key has no discovery prompt and checks access before loading WASM.
  const beforeDiscovery = config.network === 'mainnet' ? async (signal: AbortSignal) => {
    const { verifyPublicNetwork } = await import('./miden/account/services.ts');
    return verifyPublicNetwork(config, signal);
  } : undefined;
  const reconnect = login === undefined ? undefined : await whileActive(active, async () => {
    const { profile, session, address } = login;
    const { browserReconnection } = await import('./evm/reconnect.ts');
    active.throwIfAborted();
    return browserReconnection({ profile, session }, config, address, active);
  });
  const binding = await bindEvmWallet(wallet, active, reconnect?.hint?.publicKey, reconnect?.forget, selected, beforeDiscovery).catch(error => {
    lifetime.abort();
    throw error;
  });
  binding.signal.addEventListener('abort', () => lifetime.abort(), { once: true });
  try {
    return await whileActive(binding.signal, async () => {
      const { MidenPilotWallet } = await import('./miden/wallet.ts');
      const preferences = {
        reconnect, recoverGuardianSwitch,
        accountId, selectAccount: selectAccount?.bind(options), signal: binding.signal, onClose: binding.close,
        onOperationUpdate: onOperationUpdate?.bind(options), noteFaucets: selectedFaucets, proving,
      };
      const session = await MidenPilotWallet.open(config, binding.signer, binding.assertActive, onProgress?.bind(options), preferences);
      if (reconnect?.hint) await binding.checkWallet();
      return session;
    });
  } catch (error) {
    binding.close();
    throw error;
  }
}
