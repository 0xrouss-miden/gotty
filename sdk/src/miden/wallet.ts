import {
  Account, AccountInterface, Endpoint, MidenClient, NetworkId, NoteFile, RpcClient,
  TransactionProver, TransactionRequest, Word, type TransactionExecution, type TransactionProof,
} from '@miden-sdk/miden-sdk';
import {
  GuardianHttpError, type DeltaObject, type HistoryOptions, type HistoryPage,
  type Signer,
} from '@openzeppelin/guardian-client';
import {
  AccountInspector, MultisigClient, summaryApprovalExpirationBlockNum, type Multisig, type Proposal,
} from '@openzeppelin/miden-multisig-client';
import { createSessionStore } from '#session-store';
import { inspectCandidateEvidence, sameCandidate } from './candidate-evidence.ts';
import { readCandidateCheckpoint, candidateOperation } from './candidate-checkpoint.ts';
import { requestCandidateAbandonment, waitForCandidateRequest } from './candidate-request.ts';
import type {
  CandidateAbandonmentCheckpoint, CandidateAbandonmentOptions, CandidateAbandonmentRequest, CandidateAbandonmentStatus,
  CandidateIdentity, ExpiredCandidateInspection, ExpiredCandidateReview,
} from './candidate-types.ts';
import { openAccount, supportsSigner } from './accounts.ts';
import { accountId, canonicalWord, testnetAddress } from './address.ts';
import { readSendOptions, type SendOptions } from './send-options.ts';
import { validateAmount } from './amount.ts';
import { listFungibleNotes, readBalance, readVault } from './assets.ts';
import type { AccountSelection, AccountSnapshot, NoteFaucets, Progress, Review, WatchAccountOptions } from './session-types.ts';
import { createAccountAuthority } from './authority.ts';
import { guardGuardianRead, guardGuardianExecution, guardGuardianDispatch, guardNotePreparation } from './client-compat.ts';
import { whileActive } from '../lifetime.ts';
import { notify } from './notifications.ts';
import { AccountConflictError, ApprovalPublicationError, PilotError, PrivateClaimUnavailableError, RecallUnavailableError } from './errors.ts';
import {
  buildPrivateFungibleSendProposal, copyPrivateFungibleSendFile, normalizeFungibleSendAssets, restorePrivateFungibleSendProposal,
} from './fungible-send.ts';
import {
  buildPrivateNonFungibleSendProposal, copyPrivateNonFungibleSendFile, normalizeNonFungibleSendAsset, restorePrivateNonFungibleSendProposal,
} from './non-fungible-send.ts';
import { noteHandleScope, withNoteHandles } from './note-file.ts';
import { AccountObserver, type ForegroundOptions } from './observer.ts';
import { approvalReadError, pendingPrivateP2idFile, publishApproval, readMakerApproval, type ReviewedProposal } from './local-proposal.ts';
import { sameReviewedOperation, readOperationHandle } from './operation-handle.ts';
import { inspectOperation, readOperationDelta } from './operations.ts';
import { reviewFungibleEffects, reviewNonFungibleClaimEffects } from './payment.ts';
import { verifyPaymentAccount } from './payment-account.ts';
import {
  authenticatePrivateClaim, authenticatePrivateNonFungibleClaim, checkClaimUnspent, checkPrivateClaimFileSize, importPrivateP2id,
  inspectPrivateFungibleClaim, inspectPrivateNonFungibleClaim,
} from './private-notes.ts';
import {
  matchesIntent, selectProposal, verifyInputProposal, type Intent, type MakerSource, type NonFungibleClaimIntent,
  type PaymentIntent, type PrivateClaimIntent, type PrivateSendIntent, type RecallableSendIntent, type RecallIntent, type StandardIntent,
} from './proposal-selection.ts';
import { proveLocally } from './local-prover.ts';
import { assertLocalProvingAvailable, proverDisclosure, readProvingMode, type ProvingMode, type ProvingServices } from './proving.ts';
import { midenTestnet, snapshotNetwork, type MidenNetwork } from './network.ts';
import { privateSendReceipt, readPrivateSendFile } from './private-send.ts';
import { publicPaymentOutput } from './public-output.ts';
import { validateReclaimAtBlock, verifyRecallableFundingOutput } from './recallable-note.ts';
import { readRecallableFunding } from './recallable-output.ts';
import type { RecallableSendOptions, RecallableSendReview, RecallOptions, RecallReview } from './recall-types.ts';
import { prepareSwapOffer, reviewSwapEffects } from './swap.ts';
import { buildSwapOfferProposal, isSwapCreation, restoreSwapOfferProposal } from './swap-maker.ts';
import { importSwapReturn, readSwapBackupTerms } from './swap-return.ts';
import type { SwapReturnImport, SwapReturnOptions } from './swap-return-types.ts';
import { signedSummaryAnchor } from './transaction-id.ts';
import type {
  ConfirmPrivateDisclosure, OperationHandle, OperationStatus, OperationUpdate, PrivateClaimOptions, PrivateClaimReview,
  PrivateFungibleClaimOptions, PrivateFungibleClaimReview, PrivateFungibleNoteFile, PrivateFungibleSendDisclosure, PrivateFungibleSendOptions, PrivateFungibleSendReview,
  PrivateNonFungibleClaimOptions, PrivateNonFungibleClaimReview, PrivateNonFungibleNoteFile,
  PrivateNonFungibleSendOptions, PrivateNonFungibleSendReview, PrivateNoteDisclosure, RestoreSignedPrivateFungibleSendOptions,
  RestoreSignedPrivateNonFungibleSendOptions,
  PrivateNoteFile, PrivateNoteImport, PrivateSendReceipt, PrivateSendReceiptOptions, PublicPaymentOutput, PublicPaymentOutputOptions, Receipt, RestoreSwapOfferOptions, SwapAsset,
  SwapFillOptions, SwapFillReview, SwapOfferFiles, SwapOfferOptions, SwapOfferReview,
} from './types.ts';

export type { AccountAsset, OperationHandle, OperationStatus, OperationUpdate, Receipt } from './types.ts';
export type {
  CandidateAbandonmentCheckpoint, CandidateAbandonmentOptions, CandidateAbandonmentRequest, CandidateAbandonmentStatus,
  ExpiredCandidateInspection, ExpiredCandidateReview,
} from './candidate-types.ts';
export type { RecallableSendOptions, RecallableSendReview, RecallOptions, RecallReview } from './recall-types.ts';
export type { HistoryEntry, HistoryOptions, HistoryPage } from '@openzeppelin/guardian-client';

export type { MidenNetwork } from './network.ts';
export type MidenPilotConfig = MidenNetwork;

export type { SendOptions } from './send-options.ts';
export type {
  AccountSelection, AccountSnapshot, FungibleNoteToClaim, NoteFaucets, NoteToClaim, Progress, Review, Snapshot, WatchAccountOptions,
} from './session-types.ts';

type SendTerms = Pick<PrivateFungibleNoteFile, 'assets'> | Pick<PrivateNonFungibleNoteFile, 'asset'>;
type SendFile = PrivateFungibleNoteFile | PrivateNonFungibleNoteFile;
type SendReview<T extends SendTerms> = Omit<PrivateFungibleSendReview, 'assets'> & T;
type SendProposal<F extends SendFile> = {
  draft: ReviewedProposal; requestBytes: Uint8Array; file: F; boundBlock: number; expiresAt: number; fee: bigint;
};
type PrivateSendSource<F extends SendFile> = {
  build: (local: Account, nonce: number) => Promise<SendProposal<F>>;
  copyFile: (file: F) => F;
  saveNoteFile: (file: F, signal: AbortSignal) => Promise<void>;
} | {
  operation: OperationHandle;
  restore: (local: Account, nonce: number, summary: string) => Promise<SendProposal<F>>;
};
type SyncOptions = { fetchPrivateNotes?: boolean; forResubmission?: boolean; signal?: AbortSignal };
type SyncedState = {
  canonical: { nonce: number; commitment: string };
  nonce: number;
  pending: boolean;
  localCommitment?: string;
  syncHeight: number;
};
type ReadyAccount = { nonce: number; local: Account; localCommitment: string };

type Attempt = {
  operation: OperationHandle;
  verifyCheckpoint?: OperationUpdate;
  verifyRecallInput?: (signal: AbortSignal) => Promise<void>;
  scanFrom: number;
  initialCommitment: string;
  inputNoteId?: string;
  execution?: TransactionExecution;
  canRetryProof: boolean;
  submission?: { proof: TransactionProof; txId: string; txExpiresAt: number; eligible: boolean };
};

const recallableSendFields = new Set(['to', 'amount', 'reclaimAtBlock', 'signal']);

function swapAsset(input: SwapAsset): SwapAsset {
  return Object.freeze({ faucetId: accountId(input.faucetId), amount: validateAmount(input.amount) });
}

function copyOfferFiles(files: SwapOfferFiles): SwapOfferFiles {
  return { ...files, offer: swapAsset(files.offer), request: swapAsset(files.request),
    offerFile: Uint8Array.from(files.offerFile), returnFile: Uint8Array.from(files.returnFile) };
}

type SessionStore = Awaited<ReturnType<typeof createSessionStore>>;

async function releaseStore(client: MidenClient | undefined, store: SessionStore | undefined): Promise<void> {
  try { await client?.[Symbol.asyncDispose](); }
  finally { await store?.remove(); }
}

function reviewLifetime(caller?: AbortSignal): AbortController {
  const lifetime = new AbortController();
  if (!caller) return lifetime;
  return { signal: AbortSignal.any([caller, lifetime.signal]), abort: () => lifetime.abort() };
}

type PendingReview = {
  draft: ReviewedProposal;
  verifyCheckpoint?: OperationUpdate;
  review: Review | RecallReview | RecallableSendReview | PrivateFungibleClaimReview | PrivateNonFungibleClaimReview | SendReview<SendTerms> | SwapFillReview | SwapOfferReview;
  intent: Intent;
  lifetime: AbortController;
  file?: PrivateNoteFile;
};

/** A single authenticated, disposable account client. The caller owns the session lifetime. */
type OpenPreferences = AccountSelection & { signal?: AbortSignal; onClose?: () => void; onOperationUpdate?: OperationUpdate; noteFaucets?: NoteFaucets };
type SessionConfig<Mode extends ProvingMode> = MidenPilotConfig & ProvingServices<Mode> & { readonly proving: Mode };

export class MidenPilotWallet<Mode extends ProvingMode = 'remote'> {
  readonly #config: SessionConfig<Mode>;
  readonly id: string;
  readonly address: string;
  readonly tokenId: string;
  #review?: PendingReview;
  #candidateReview?: ExpiredCandidateReview;
  #acknowledgedCandidate?: Extract<CandidateAbandonmentCheckpoint, { phase: 'acknowledged' }>;
  #attempt?: Attempt;
  #receipt?: Receipt;
  #expired = false;
  readonly #observer: AccountObserver<AccountSnapshot>;
  #closing?: Promise<void>;
  #recoveryIncomplete = false;
  readonly #rpc: RpcClient;
  readonly #openingCommitment: string;
  readonly #guardianCommitment: string;
  readonly #guardianScheme: Multisig['guardianScheme'];

  private constructor(
    private readonly client: MidenClient,
    private readonly multisigs: MultisigClient,
    private readonly account: Multisig,
    config: SessionConfig<Mode>,
    private readonly store: SessionStore,
    private readonly authority: ReturnType<typeof createAccountAuthority>,
    readonly recovered: boolean,
    private readonly progress: Progress,
    private readonly onClose?: () => void,
    private readonly onOperationUpdate?: OperationUpdate,
    private readonly noteFaucets?: 'all' | ReadonlySet<string>,
  ) {
    this.#config = config;
    this.id = account.accountId;
    this.#openingCommitment = withNoteHandles(own => own(account.account.to_commitment()).toHex());
    this.#guardianCommitment = canonicalWord(account.guardianCommitment);
    this.#guardianScheme = account.guardianScheme;
    this.address = testnetAddress(this.id);
    this.tokenId = accountId(config.tokenId);
    this.#rpc = new RpcClient(new Endpoint(config.rpcUrl));
    this.#observer = new AccountObserver(authority, () => this.#readSnapshot());
  }

  get signal(): AbortSignal { return this.authority.signal; }
  get proving(): Mode { return this.#config.proving; }

  static open(network: MidenPilotConfig, source: Signer, assertHost: () => void, progress?: Progress,
    preferences?: OpenPreferences & { proving?: 'remote' }): Promise<MidenPilotWallet>;
  static open<Mode extends ProvingMode>(network: MidenPilotConfig, source: Signer, assertHost: () => void, progress: Progress | undefined,
    preferences: OpenPreferences & { proving: Mode }): Promise<MidenPilotWallet<Mode>>;
  static open(network: MidenPilotConfig, source: Signer, assertHost: () => void, progress: Progress | undefined,
    preferences: OpenPreferences & { proving?: ProvingMode }): Promise<MidenPilotWallet<ProvingMode>>;
  static async open(
    network: MidenPilotConfig, source: Signer, assertHost: () => void, progress: Progress = () => {},
    preferences: OpenPreferences & { proving?: ProvingMode } = {},
  ) {
    if (!preferences || typeof preferences !== 'object' || Array.isArray(preferences)) throw new PilotError('Supply the Miden session options.');
    const { proving, signal: hostSignal, accountId: selectedId, selectAccount, onClose, onOperationUpdate, noteFaucets: issuers } = preferences;
    const mode = readProvingMode(proving);
    if (mode === 'local') assertLocalProvingAvailable();
    const endpoints = snapshotNetwork(network);
    const config = Object.freeze({ ...endpoints, proving: mode, prover: proverDisclosure(mode, endpoints.proverUrl) });
    const selection = { accountId: selectedId, selectAccount: selectAccount?.bind(preferences) };
    const noteFaucets = issuers === undefined || issuers === 'all' ? issuers : new Set(issuers.map(accountId));
    const authority = createAccountAuthority(source, assertHost, hostSignal);
    const { signal, assertActive: assertSession } = authority;
    assertSession();
    let store: SessionStore | undefined;
    let client: MidenClient | undefined;
    let multisigs: MultisigClient | undefined;
    try {
      store = await createSessionStore();
      assertSession();
      client = await MidenClient.create({
        rpcUrl: config.rpcUrl,
        proverUrl: mode === 'local' ? 'local' : config.proverUrl,
        feeFaucetId: config.tokenId,
        noteTransportUrl: config.noteTransportUrl ?? midenTestnet.noteTransportUrl,
        storeName: store.name,
        exclusive: true,
        useWorker: false,
        autoSync: false,
      });
      assertSession();
      multisigs = new MultisigClient(client, {
        guardianEndpoint: config.guardianUrl,
        midenRpcEndpoint: config.rpcUrl,
        prover: mode === 'local' ? undefined : { url: config.proverUrl },
        executionMode: 'self_executed',
      });
      const { account, recovered } = await openAccount(client, multisigs, authority, config.tokenId, selection, progress);
      const wallet = new MidenPilotWallet(client, multisigs, account, config, store, authority, recovered, progress,
        onClose?.bind(preferences), onOperationUpdate?.bind(preferences), noteFaucets);
      if (wallet.recovered) await wallet.#recoverPublicNotes();
      assertSession();
      signal.addEventListener('abort', wallet.#onAbort, { once: true });
      return wallet;
    } catch (error) {
      const failure = signal.aborted ? signal.reason : error;
      authority.close();
      void multisigs?.endSession().catch(() => false);
      await releaseStore(client, store);
      throw failure;
    }
  }

  #onAbort = () => { void this.close().catch(() => undefined); };

  close(): Promise<void> {
    if (this.#closing) return this.#closing;
    this.#review = undefined;
    this.#candidateReview = undefined;
    this.#acknowledgedCandidate = undefined;
    this.#attempt = undefined;
    this.#receipt = undefined;
    this.signal.removeEventListener('abort', this.#onAbort);
    this.#closing = (async () => {
      await this.#observer.drain();
      await releaseStore(this.client, this.store);
    })();
    this.authority.close();
    // Logout signs with this device's captured grant and can run while a WASM request drains.
    void this.multisigs.endSession().catch(() => false);
    this.multisigs.guardianClient.setSession(null);
    this.onClose?.();
    return this.#closing;
  }

  /** Read the canonical fungible vault for this account, without discovering notes or reconciling proposals. */
  async getFungibleBalances({ signal: caller }: { signal?: AbortSignal } = {}): Promise<{ faucetId: string; amount: string }[]> {
    const signal = caller ? AbortSignal.any([this.signal, caller]) : this.signal;
    const check = () => this.#active(signal);
    return whileActive(signal, () => this.#observer.read(async () => {
      check();
      if (this.#attempt || this.#review?.draft.signed) throw new AccountConflictError('account_busy');
      const guardian = this.multisigs.guardianClient;
      return guardGuardianRead(guardian, check, () => this.#readFungibleBalances(check));
    }));
  }

  #matchesSigningPolicy(account: Account): boolean {
    // The pinned inspector checks the guarded-multisig auth_tx procedure before reading its policy.
    const policy = AccountInspector.fromAccount(account);
    return policy.numSigners === 1 && policy.signerCommitments.length === 1 &&
      supportsSigner(policy, this.authority.signer) && policy.guardianScheme === this.#guardianScheme &&
      !!policy.guardianCommitment && canonicalWord(policy.guardianCommitment) === this.#guardianCommitment;
  }

  async #readFungibleBalances(check: () => void): Promise<{ faucetId: string; amount: string }[]> {
    const guardian = this.multisigs.guardianClient;
    const head = await guardian.getCanonicalNonce(this.id);
    check();
    const changed = () => new AccountConflictError('account_state_changed');
    if (head.accountId !== this.id || !Number.isSafeInteger(head.nonce) || head.nonce < 0) throw changed();
    const nonce = BigInt(head.nonce), commitment = canonicalWord(head.commitment);
    const scope = noteHandleScope(), { own } = scope;
    try {
      let account = await this.client.accounts.get(this.id);
      if (account) own(account);
      check();
      const localNonce = account ? own(account.nonce()).asInt() : undefined;
      if (account && own(account.id()).toString() !== this.id) throw changed();
      if (localNonce !== undefined && localNonce > nonce) throw changed();
      if (account && localNonce === nonce && own(account.to_commitment()).toHex() !== commitment) throw changed();
      if (!account || localNonce !== nonce) {
        if (nonce === 0n) throw changed();
        const state = await guardian.getState(this.id);
        check();
        if (state.accountId !== this.id || canonicalWord(state.commitment) !== commitment) throw changed();
        // Another device advanced the private account. Verify this snapshot without changing our store.
        account = own(Account.deserialize(Uint8Array.from(atob(state.stateJson.data), char => char.charCodeAt(0))));
        if (own(account.id()).toString() !== this.id || own(account.nonce()).asInt() !== nonce ||
            own(account.to_commitment()).toHex() !== commitment) throw changed();
      }
      if (!this.#matchesSigningPolicy(account)) throw changed();
      const vault = own(account.vault());
      if (nonce === 0n && (commitment !== this.#openingCommitment || vault.assets().map(own).length)) throw changed();
      const proof = own(await this.#rpc.getAccountProof(own(account.id())));
      check();
      const onChain = own(proof.accountCommitment()).toHex();
      const undeployed = nonce === 0n && onChain === '0x' + '0'.repeat(64);
      if (own(proof.accountId()).toString() !== this.id || (!undeployed && onChain !== commitment)) throw changed();
      const tail = await guardian.getStateTail(this.id);
      check();
      if (tail.queue.length || tail.acceptsSubmissions !== true) throw new AccountConflictError('account_busy');
      if (tail.state.accountId !== this.id || canonicalWord(tail.state.commitment) !== commitment) throw changed();
      return vault.fungibleAssets().map(own).map(asset => ({
        faucetId: own(asset.faucetId()).toBech32(NetworkId.testnet(), AccountInterface.BasicWallet),
        amount: asset.amount().toString(),
      }));
    } finally { scope.close(); }
  }

  /** Read canonical Guardian history, newest first. Resume with the page's opaque nextCursor. */
  getHistory({ limit, cursor }: HistoryOptions = {}): Promise<HistoryPage> {
    return this.#observer.read(() => {
      if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 500)) {
        throw new RangeError('History page size must be an integer between 1 and 500.');
      }
      if (cursor !== undefined && typeof cursor !== 'string') throw new TypeError('Expected a Guardian history cursor.');
      return this.account.deltaHistory({ limit, cursor });
    });
  }

  refresh(): Promise<AccountSnapshot> {
    return this.#observer.refresh();
  }

  watchAccount(options: WatchAccountOptions): () => void {
    return this.#observer.watch(options);
  }

  async #readSnapshot(): Promise<AccountSnapshot> {
    if (this.#recoveryIncomplete) await this.#recoverPublicNotes();
    const { pending, localCommitment, canonical, syncHeight, assets, balance, nonce } = await this.#withSync(
      { fetchPrivateNotes: true }, ({ pending, localCommitment, canonical, syncHeight }, local) => {
        if (!local || !localCommitment) throw new PilotError('Account unavailable. Try again in a moment.');
        return { pending, localCommitment, canonical, syncHeight, ...readVault(local, this.tokenId) };
      },
    );
    const available = await listFungibleNotes(this.client, this.id);
    const notes = available.filter(note => note.faucetId === this.tokenId).map(({ id, sender, amount, visibility }) => ({ id, sender, amount, visibility }));
    const selected = this.noteFaucets;
    const history = await this.account.deltaHistory({ limit: 12 });
    const submission = this.#attempt?.submission;
    return {
      account: { id: this.id, address: this.address, nonce, commitment: localCommitment, assets },
      guardian: { nonce: canonical.nonce, commitment: canonical.commitment }, syncHeight,
      ...(selected === undefined ? {} : { fungibleNotes: selected === 'all' ? available : available.filter(note => selected.has(note.faucetId)) }),
      notes, history: history.entries, balance,
      pending, receipt: this.#receipt && { ...this.#receipt }, expired: this.#expired, retryProof: this.#attempt?.canRetryProof ?? false,
      ...(submission?.eligible && { retrySubmission: { txId: submission.txId, txExpiresAt: submission.txExpiresAt } }),
      recoveryIncomplete: this.#recoveryIncomplete,
    };
  }

  /** Read an operation saved by this app, including from an earlier browser session. */
  async getOperationStatus(saved: OperationHandle): Promise<OperationStatus> {
    this.#active();
    const operation = readOperationHandle(saved, this.id, this.account.guardianCommitment);
    return this.#observer.read(async () => {
      const attempt = this.#attempt;
      const { result } = await inspectOperation(operation, this.multisigs.guardianClient, this.#rpc, operation.scanFrom);
      this.#active();
      if (result.status === 'confirmed') this.#recordConfirmation(attempt, operation, result.receipt);
      return result;
    });
  }

  /** Inspect the original proposal, including from a handle saved on an earlier device. */
  inspectExpiredCandidate(saved: OperationHandle, { signal: caller }: { signal?: AbortSignal } = {}): Promise<ExpiredCandidateInspection> {
    const signal = caller ? AbortSignal.any([this.signal, caller]) : this.signal;
    const operation = readOperationHandle(saved, this.id, this.#guardianCommitment);
    return whileActive(signal, () => this.#observer.read(async () => {
      const result = await this.#inspectCandidate(operation, signal);
      this.#active(signal);
      this.#candidateReview = result.status === 'eligible' ? Object.freeze(result.review) : undefined;
      return result;
    }));
  }

  /** The wallet owner can request quarantine once for a review issued by this session. */
  async requestCandidateAbandonment(review: ExpiredCandidateReview, options: CandidateAbandonmentOptions): Promise<CandidateAbandonmentRequest> {
    const { signal: caller, saveCheckpoint } = options;
    const signal = caller ? AbortSignal.any([this.signal, caller]) : this.signal;
    this.#active(signal);
    if (!review || review !== this.#candidateReview) throw new PilotError('Inspect the current candidate before requesting its abandonment.');
    if (options.acceptDependentOperationRisk !== true) {
      throw new PilotError('Confirm that a dependent operation added by another device could lose its previous account state.');
    }
    if (typeof saveCheckpoint !== 'function') throw new TypeError('Supply a durable checkpoint writer for this request.');
    this.#candidateReview = undefined;
    const operation = candidateOperation(review);
    return waitForCandidateRequest(signal, onDispatch => this.#exclusive(async () => {
      const check = () => this.#active(signal);
      const revalidate = async () => {
        check();
        const current = await this.authority.readOnly(() => this.#inspectCandidate(operation, signal, review));
        check();
        if (current.status !== 'eligible' || !sameCandidate(current.review, review)) throw new AccountConflictError('account_state_changed');
      };
      const result = await requestCandidateAbandonment({
        guardianUrl: this.#config.guardianUrl, signer: this.authority.signer, review, signal, saveCheckpoint, revalidate, check, onDispatch,
      });
      if (result.status === 'acknowledged' && !this.signal.aborted) this.#acknowledgedCandidate = result.checkpoint;
      return result;
    }, { preserveOutcomeOnClose: true, drainOnAbort: signal }));
  }

  /** Check a portable request without obtaining another owner signature. */
  getCandidateAbandonment(saved: CandidateAbandonmentCheckpoint, { signal: caller }: { signal?: AbortSignal } = {}): Promise<CandidateAbandonmentStatus> {
    const signal = caller ? AbortSignal.any([this.signal, caller]) : this.signal;
    const checkpoint = readCandidateCheckpoint(saved, this.id, this.#guardianCommitment);
    const operation = candidateOperation(checkpoint);
    return whileActive(signal, () => this.#observer.read(async () => {
      const result = await this.#inspectCandidate(operation, signal, checkpoint);
      this.#active(signal);
      if (result.status === 'notExpired') return { status: 'inconclusive', reason: 'The chain tip has not passed the signed expiry.' };
      if (result.status !== 'eligible') return result;
      const acknowledged = this.#acknowledgedCandidate;
      if (!acknowledged || !sameCandidate(acknowledged, result.review)) return { status: 'requestUnconfirmed' };
      if (acknowledged.guardianState !== 'pending') return { status: 'inconclusive', reason: 'Guardian returned a resolved request but still lists its candidate.' };
      return { status: 'waiting' };
    }));
  }

  #inspectCandidate(operation: OperationHandle, signal: AbortSignal, expected?: CandidateIdentity): Promise<ExpiredCandidateInspection> {
    const check = () => this.#active(signal);
    check();
    const guardian = this.multisigs.guardianClient;
    const checkAccount = (account: Account) => account.isPrivate() && this.#matchesSigningPolicy(account) &&
      withNoteHandles(own => own(account.nonce()).asInt() !== 0n || own(account.to_commitment()).toHex() === this.#openingCommitment);
    return guardGuardianRead(guardian, check, () => inspectCandidateEvidence({ guardian, rpc: this.#rpc, checkAccount, check }, operation, expected));
  }

  /** Return the public P2ID from this payer's exact included transaction, including after its recipient claims it. */
  async getPublicPaymentOutput({
    operation: saved, txId, recipientId, faucetId, amount, signal: caller,
  }: PublicPaymentOutputOptions): Promise<PublicPaymentOutput | null> {
    const signal = caller ? AbortSignal.any([this.signal, caller]) : this.signal;
    const check = () => this.#active(signal);
    check();
    const operation = readOperationHandle(saved, this.id, this.account.guardianCommitment);
    if (typeof txId !== 'string' || txId.length !== 66 || !/^0x[0-9a-f]{64}$/i.test(txId)) {
      throw new PilotError('Supply the original Miden transaction ID.');
    }
    const terms = { recipientId: accountId(recipientId), faucetId: accountId(faucetId), amount: validateAmount(amount) };
    if (operation.txId !== txId.toLowerCase() || operation.txExpiresAt === undefined) return null;
    return whileActive(signal, () => this.#observer.read(() =>
      publicPaymentOutput(this.multisigs.guardianClient, this.#rpc, operation, terms, this.tokenId, check)));
  }

  /** Verify that the selected payer funded this exact backup, including after a device change. */
  async getPrivateSendReceipt({ operation: saved, file: backup, signal: caller }: PrivateSendReceiptOptions): Promise<PrivateSendReceipt | null> {
    const signal = caller ? AbortSignal.any([this.signal, caller]) : this.signal;
    const check = () => this.#active(signal);
    check();
    const operation = readOperationHandle(saved, this.id, this.account.guardianCommitment);
    const file = readPrivateSendFile(backup, operation);
    return whileActive(signal, () => this.#observer.read(async () => {
      const attempt = this.#attempt;
      const receipt = await privateSendReceipt(this.multisigs.guardianClient, this.#rpc, operation, file, this.tokenId, check);
      check();
      if (receipt && attempt?.operation.txId === receipt.txId) {
        this.#recordConfirmation(attempt, { ...operation, txId: receipt.txId, txExpiresAt: operation.txExpiresAt ?? attempt.operation.txExpiresAt },
          { proposalId: operation.proposalId, txId: receipt.txId, block: receipt.block });
      }
      return receipt;
    }));
  }

  /** Check that the selected offer was funded by this exact canonical creation. Guardian receives only the account and nonce. */
  async verifySwapOfferCreation(saved: OperationHandle, noteId: string): Promise<boolean> {
    this.#active();
    const operation = readOperationHandle(saved, this.id, this.account.guardianCommitment);
    if (typeof noteId !== 'string' || !/^0x[0-9a-f]{64}$/i.test(noteId)) throw new PilotError('Supply the original swap note ID.');
    return this.#observer.read(async () => (await readOperationDelta(this.multisigs.guardianClient, operation, (delta, summary, proposalId) =>
      delta.status.status === 'canonical' && proposalId === operation.proposalId &&
      isSwapCreation(summary, this.id, noteId.toLowerCase(), this.tokenId))) === true);
  }

  prepareSend(input: SendOptions<Mode>): Promise<Review>;
  prepareSend(recipient: string, amount: string): Promise<Review>;
  async prepareSend(value: string | SendOptions<Mode>, amount?: string): Promise<Review> {
    const input = readSendOptions(value, amount);
    const caller = input.signal;
    const signal = caller ? AbortSignal.any([this.signal, caller]) : this.signal;
    const check = () => this.#active(signal);
    check();
    const reusePendingProposal = input.reusePendingProposal !== false;
    const scoped = caller !== undefined || !reusePendingProposal;
    const prepare = async () => {
      check();
      if ((scoped && (this.#attempt || this.#review?.draft.signed)) || (caller && this.#review)) throw new AccountConflictError('account_busy');
      const recipientId = accountId(input.to.trim());
      if (recipientId === this.id) throw new PilotError('Enter a different Miden account address.');
      const units = validateAmount(input.amount);
      const faucetId = input.faucetId === undefined ? this.tokenId : accountId(input.faucetId);
      const retained = this.#review?.draft.publicationUnknown ? this.#review.intent : undefined;
      if (retained && (retained.kind !== 'send' || retained.recipient !== recipientId || retained.faucetId !== faucetId ||
          retained.reclaimAtBlock !== undefined || retained.amount !== units || retained.visibility !== input.visibility)) {
        throw new AccountConflictError('account_busy');
      }
      if (input.visibility === 'private') {
        const { saveNoteFile, confirmDisclosure } = input;
        await this.#confirmPrivate('send', recipientId, faucetId, units, confirmDisclosure, undefined, signal);
        check();
        return this.#prepare({
          kind: 'send', recipient: recipientId, faucetId, amount: units, visibility: 'private', saveNoteFile,
        }, reusePendingProposal, caller);
      }
      return this.#prepare({
        kind: 'send', recipient: recipientId, faucetId, amount: units, visibility: 'public',
      }, reusePendingProposal, caller);
    };
    return this.#prepareNote(signal, prepare, scoped);
  }

  importPrivateNote(bytes: Uint8Array, expectedNoteId: string, { faucetId: requested }: { faucetId?: string } = {}): Promise<PrivateNoteImport> {
    const copy = Uint8Array.from(bytes);
    return this.#exclusive(() => {
      const faucetId = requested === undefined ? this.tokenId : accountId(requested);
      return importPrivateP2id(this.client, this.#rpc, this.id, faucetId, copy, expectedNoteId, this.signal);
    });
  }

  /** Fund a public USDCx note that the sender may consume from an absolute Miden block. */
  async prepareRecallableSend(options: RecallableSendOptions): Promise<RecallableSendReview> {
    if (!options || typeof options !== 'object') throw new PilotError('Supply the public payment terms.');
    const prototype = Object.getPrototypeOf(options);
    if ((prototype !== null && prototype !== Object.prototype) || 'visibility' in options || 'faucetId' in options ||
        Reflect.ownKeys(options).some(key => typeof key !== 'string' || !recallableSendFields.has(key))) {
      throw new PilotError('prepareRecallableSend accepts only to, amount, reclaimAtBlock and signal in a plain options object for a public USDCx payment.');
    }
    const { to, amount, reclaimAtBlock, signal: caller } = options;
    const signal = caller ? AbortSignal.any([this.signal, caller]) : this.signal;
    const check = () => this.#active(signal);
    check();
    const recipient = accountId(typeof to === 'string' ? to.trim() : ''), units = validateAmount(amount);
    if (recipient === this.id) throw new PilotError('Enter a different Miden account address.');
    const height = validateReclaimAtBlock(reclaimAtBlock);
    return this.#prepareNote(signal, async () => {
      if (this.#attempt || this.#review) throw new AccountConflictError('account_busy');
      validateReclaimAtBlock(height, await this.#rpcTip());
      check();
      return this.#prepare({ kind: 'send', visibility: 'public', recipient, amount: units,
        faucetId: this.tokenId, reclaimAtBlock: height }, false, caller);
    });
  }

  /** Recover this sender's exact, still available public note after its reference height. */
  async prepareRecall({ operation: saved, noteId: expectedNoteId, signal: caller }: RecallOptions): Promise<RecallReview> {
    const signal = caller ? AbortSignal.any([this.signal, caller]) : this.signal;
    const check = () => this.#active(signal);
    check();
    const operation = readOperationHandle(saved, this.id, this.#guardianCommitment);
    if (typeof expectedNoteId !== 'string' || !/^0x[0-9a-f]{64}$/i.test(expectedNoteId)) throw new PilotError('Supply the original payment note ID.');
    const noteId = expectedNoteId.toLowerCase();
    return this.#prepareNote(signal, async () => {
      if (this.#attempt || this.#review) throw new AccountConflictError('account_busy');
      const funded = await readRecallableFunding(this.multisigs.guardianClient, this.#rpc, operation, noteId, this.tokenId, check);
      check();
      if (funded.status === 'unavailable') throw new RecallUnavailableError(noteId, { reason: 'unverified' });
      if (funded.status === 'spent') throw new RecallUnavailableError(noteId, { reason: 'spent' });
      if (funded.status === 'tooEarly') throw new RecallUnavailableError(noteId, {
        reason: 'too-early', reclaimAtBlock: funded.reclaimAtBlock, observedTip: funded.observedTip,
      });
      const existing = await this.client.notes.get(noteId);
      try {
        check();
        if (existing?.isConsumed()) throw new RecallUnavailableError(noteId, { reason: 'spent' });
        if (!existing?.isAuthenticated()) {
          const file = NoteFile.deserialize(funded.authenticatedNoteFile);
          try {
            const imported = await this.client.notes.import(file);
            check();
            if (imported !== noteId) throw new PilotError('Miden imported a different payment note.');
          } finally { file.free?.(); }
        }
      } finally { existing?.free?.(); }
      const { recipientId, reclaimAtBlock, txId, block, amount, faucetId } = funded;
      return this.#prepare({ kind: 'claim', requireV2: true, note: { id: noteId }, authenticated: funded.input,
        assets: [{ faucetId, amount }], recall: { recipientId, reclaimAtBlock, txId, block, amount, faucetId } }, false, caller);
    });
  }

  /** Inspect a supplied P2ID, ask before an account or note lookup, then review its authenticated credit and fee. */
  async preparePrivateClaim(options: PrivateClaimOptions<Mode>): Promise<PrivateClaimReview> {
    const { faucetId, amount, noteId, noteBytes, signal, reusePendingProposal, confirmDisclosure } = options;
    const review = await this.#prepareSuppliedClaim('legacy', {
      noteId, noteBytes, signal, reusePendingProposal, expectedAssets: [{ faucetId, amount }],
      confirmDisclosure: ({ assets, ...details }, active) =>
        typeof confirmDisclosure === 'function' && confirmDisclosure.call(options, { ...details, ...assets[0] }, active),
    });
    const { assets, ...details } = review;
    return Object.freeze({ ...details, ...assets[0] });
  }

  /** Claim every fungible asset in one original private P2ID with one approval. */
  preparePrivateFungibleClaim(options: PrivateFungibleClaimOptions<Mode>): Promise<PrivateFungibleClaimReview> {
    return this.#prepareSuppliedClaim('fungible', options);
  }

  /** Claim one exact non-fungible asset from an authenticated private P2ID. */
  preparePrivateNonFungibleClaim(options: PrivateNonFungibleClaimOptions<Mode>): Promise<PrivateNonFungibleClaimReview> {
    return this.#prepareSuppliedClaim('nonFungible', options);
  }

  #prepareSuppliedClaim(kind: 'fungible' | 'legacy', options: PrivateFungibleClaimOptions<Mode>): Promise<PrivateFungibleClaimReview>;
  #prepareSuppliedClaim(kind: 'nonFungible', options: PrivateNonFungibleClaimOptions<Mode>): Promise<PrivateNonFungibleClaimReview>;
  async #prepareSuppliedClaim(...args: [kind: 'nonFungible', options: PrivateNonFungibleClaimOptions<Mode>] |
    [kind: 'fungible' | 'legacy', options: PrivateFungibleClaimOptions<Mode>]) {
    const [kind, options] = args;
    const caller = options.signal;
    const signal = caller ? AbortSignal.any([this.signal, caller]) : this.signal;
    const check = () => this.#active(signal);
    check();
    const original = options.noteBytes;
    checkPrivateClaimFileSize(original);
    const noteBytes = Uint8Array.from(original);
    const request = kind === 'nonFungible' ? {
      kind: 'nonFungible' as const, payment: inspectPrivateNonFungibleClaim(noteBytes, options.noteId, this.id, options.expectedAsset),
      confirm: options.confirmDisclosure,
    } : {
      kind: 'fungible' as const, payment: inspectPrivateFungibleClaim(noteBytes, options.noteId, this.id, options.expectedAssets),
      confirm: options.confirmDisclosure,
    };
    const { reusePendingProposal = false } = options;
    return this.#prepareNote(signal, async () => {
      check();
      if (this.#attempt || this.#review) throw new AccountConflictError('account_busy');
      if (request.kind === 'nonFungible') {
        const authenticated = await authenticatePrivateNonFungibleClaim(this.client, this.#rpc, this.#config, noteBytes, request.payment, request.confirm, signal);
        check();
        return this.#prepare({ kind: 'claim', authenticated, note: { id: authenticated.noteId }, asset: request.payment.asset, requireV2: true },
          reusePendingProposal, caller);
      }
      const authenticated = await authenticatePrivateClaim(this.client, this.#rpc, this.#config, noteBytes, request.payment, request.confirm, signal);
      check();
      return this.#prepare({ kind: 'claim', authenticated, note: { id: authenticated.noteId }, assets: request.payment.assets, requireV2: kind !== 'legacy' },
        reusePendingProposal, caller);
    });
  }

  /** Locate and import a funded offer's private return using only the maker's saved files. */
  async importSwapReturn({ noteId, offerFile, returnFile, confirmDisclosure }: SwapReturnOptions): Promise<SwapReturnImport> {
    const options = { noteId, offerFile: Uint8Array.from(offerFile), returnFile: Uint8Array.from(returnFile), confirmDisclosure };
    return this.#exclusive(() => this.authority.readOnly(() =>
      importSwapReturn(this.client, this.#rpc, this.#config, this.id, options, this.signal)));
  }

  prepareClaim(noteId: string, { faucetId: requested, confirmDisclosure }: { faucetId?: string; confirmDisclosure?: ConfirmPrivateDisclosure<Mode> } = {}): Promise<Review> {
    return this.#prepareReview(async () => {
      const faucetId = requested === undefined ? this.tokenId : accountId(requested);
      (await this.client.syncChain()).free?.();
      const note = (await listFungibleNotes(this.client, this.id)).find(item => item.id === noteId && item.faucetId === faucetId);
      if (!note) throw new PilotError('This note is no longer available. Refresh your balance.');
      if (note.visibility === 'private') await this.#confirmPrivate('claim', this.id, note.faucetId, note.amount, confirmDisclosure, note.id);
      return this.#prepare({ kind: 'claim', note });
    });
  }

  /** Fund one standard private P2ID for a single recipient. Each new preparation creates a distinct note. */
  async preparePrivateFungibleSend({ to, assets, saveNoteFile, confirmDisclosure, signal }: PrivateFungibleSendOptions<Mode>): Promise<PrivateFungibleSendReview> {
    const recipient = accountId(to), terms = { assets: normalizeFungibleSendAssets(assets) };
    return this.#openPrivateSend(recipient, terms, confirmDisclosure, signal, { saveNoteFile, copyFile: copyPrivateFungibleSendFile,
      build: (local, nonce) => buildPrivateFungibleSendProposal(this.client, this.account, local, nonce, recipient, terms.assets, this.tokenId) });
  }

  /** Fund one private P2ID with exactly the selected piece from the current sender vault. */
  async preparePrivateNonFungibleSend({ to, asset, saveNoteFile, confirmDisclosure, signal }: PrivateNonFungibleSendOptions<Mode>): Promise<PrivateNonFungibleSendReview> {
    const recipient = accountId(to), terms = { asset: normalizeNonFungibleSendAsset(asset) };
    return this.#openPrivateSend(recipient, terms, confirmDisclosure, signal, { saveNoteFile, copyFile: copyPrivateNonFungibleSendFile,
      build: (local, nonce) => buildPrivateNonFungibleSendProposal(this.client, this.account, local, nonce, recipient, terms.asset, this.tokenId) });
  }

  /** Reopen a signed payment using the original note backup and its approval-only handle. */
  async restoreSignedPrivateFungibleSend(options: RestoreSignedPrivateFungibleSendOptions<Mode>): Promise<PrivateFungibleSendReview> {
    const { operation, file } = this.#readPrivateSendBackup(options.operation, options.file, copyPrivateFungibleSendFile);
    return this.#openPrivateSend(file.recipientId, { assets: file.assets }, options.confirmDisclosure, options.signal, { operation,
      restore: (local, nonce, summary) => restorePrivateFungibleSendProposal(this.client, this.account, local, nonce, file, summary, this.tokenId) });
  }

  /** Reopen the original signed payment of an indivisible piece on a fresh device. */
  async restoreSignedPrivateNonFungibleSend(options: RestoreSignedPrivateNonFungibleSendOptions<Mode>): Promise<PrivateNonFungibleSendReview> {
    const { operation, file } = this.#readPrivateSendBackup(options.operation, options.file, copyPrivateNonFungibleSendFile);
    return this.#openPrivateSend(file.recipientId, { asset: file.asset }, options.confirmDisclosure, options.signal, { operation,
      restore: (local, nonce, summary) => restorePrivateNonFungibleSendProposal(this.client, this.account, local, nonce, file, summary, this.tokenId) });
  }

  #readPrivateSendBackup<F extends SendFile>(saved: OperationHandle, original: F, copy: (file: F, bound: number) => F) {
    const operation = readOperationHandle(saved, this.id, this.#guardianCommitment);
    const file = copy(original, operation.scanFrom);
    if (file.senderId !== this.id || file.proposalId !== operation.proposalId || operation.txId !== undefined) {
      throw new PilotError('Choose the original note backup and its approval-only handle for this sender.');
    }
    return { operation, file };
  }

  #openPrivateSend<T extends SendTerms, F extends SendFile>(recipientId: string, terms: T,
    confirm: (details: Omit<PrivateFungibleSendDisclosure<Mode>, 'assets'> & T, signal: AbortSignal) => boolean | Promise<boolean>,
    caller: AbortSignal | undefined, source: PrivateSendSource<F>): Promise<SendReview<T>> {
    if ('build' in source && typeof source.saveNoteFile !== 'function') throw new PilotError('Choose where to save the private note before preparing this transfer.');
    const signal = caller ? AbortSignal.any([this.signal, caller]) : this.signal;
    const check = () => this.#active(signal);
    check();
    if (recipientId === this.id) throw new PilotError('Enter a different Miden account address.');
    return this.#prepareNote(signal, async () => {
      check();
      if (this.#review || this.#attempt) throw new AccountConflictError('account_busy');
      const disclosure: Omit<PrivateFungibleSendDisclosure<Mode>, 'assets'> = {
        action: 'send', accountId: this.id, recipientId,
        guardian: { url: this.#config.guardianUrl, receives: 'full-private-note-and-signed-summary' },
        prover: { ...this.#config.prover },
        rpc: { url: this.#config.rpcUrl, receives: 'sync-queries-and-proven-transaction' },
        validators: { receives: 'transaction-inputs' },
      };
      if (typeof confirm !== 'function' || await whileActive(signal, () => confirm({ ...disclosure, ...terms }, signal)) !== true) {
        throw new PilotError('Permission is required before preparing the private transfer.');
      }
      check();
      const { draft, file, requestBytes, boundBlock, expiresAt, fee } = await this.#withReadyAccount(signal, ({ nonce, local }) =>
        'build' in source
          ? source.build(local, nonce + 1)
          : this.#restorePrivateSend(source.operation, nonce + 1, signal, summary => source.restore(local, nonce + 1, summary)));
      check();
      const operation = this.#operationFor(draft.proposal, boundBlock, expiresAt);
      const details: Omit<PrivateFungibleSendReview, 'assets'> = { kind: 'send', visibility: 'private', id: draft.proposal.id,
        operation, senderId: this.id, recipientId: file.recipientId, noteId: file.noteId, fee, feeFaucetId: this.tokenId, expiresAt };
      const review: SendReview<T> = { ...details, ...terms };
      Object.freeze(review);
      const rawProposalType = 'asset' in terms ? 'private_non_fungible_send' : 'private_fungible_send';
      const intent: PrivateSendIntent = 'build' in source
        ? { kind: 'private-send', rawProposalType, requestBytes, restored: false, saveNoteFile: signal => source.saveNoteFile(source.copyFile(file), signal) }
        : { kind: 'private-send', rawProposalType, requestBytes, restored: true };
      this.#review = { draft, review, intent, lifetime: reviewLifetime(caller) };
      return review;
    });
  }

  async #restorePrivateSend<F extends SendFile>(operation: OperationHandle, nextNonce: number, signal: AbortSignal,
    restore: (summary: string) => Promise<SendProposal<F>>) {
    if (operation.nonce !== nextNonce) throw new AccountConflictError('account_state_changed');
    await this.#requireUnexecutedCreation(operation, signal);
    const delta = await this.multisigs.guardianClient.getDeltaProposal(this.id, operation.proposalId);
    this.#active(signal);
    const built = await restore(delta.deltaPayload.txSummary.data);
    this.#active(signal);
    await this.#verifyRestoredCreation(operation, built, delta, signal);
    return built;
  }

  /** Fund a new standard private SWAP. Identical prices can describe different offers. */
  async prepareSwapOffer(options: SwapOfferOptions<Mode>): Promise<SwapOfferReview> {
    const offer = swapAsset(options.offer), request = swapAsset(options.request);
    const { saveOfferFiles, confirmDisclosure } = options;
    return this.#prepareReview(() => this.authority.readOnly(async () => {
      if (typeof saveOfferFiles !== 'function') throw new PilotError('Choose where to save the offer and its return before signing.');
      await this.#confirmOffer(offer, request, confirmDisclosure);
      const built = await this.#withReadyAccount(this.signal, ({ nonce, local }) =>
        buildSwapOfferProposal(this.client, this.account, local, nonce + 1, offer, request, this.tokenId));
      return this.#stageOffer(built, { restored: false, saveOfferFiles });
    }));
  }

  /** Review the exact creation approval already held by Guardian, before any candidate or submission. */
  async restoreSwapOffer(options: RestoreSwapOfferOptions<Mode>): Promise<SwapOfferReview> {
    const operation = readOperationHandle(options.operation, this.id, this.account.guardianCommitment);
    const files = copyOfferFiles(options.files);
    const { confirmDisclosure } = options;
    return this.#prepareReview(() => this.authority.readOnly(async () => {
      if (files.makerId !== this.id || files.proposalId !== operation.proposalId || operation.txId) {
        throw new PilotError('Use the backup for this account and an approval that has no transaction ID.');
      }
      const { offer, request } = readSwapBackupTerms(this.id, files, operation.scanFrom);
      await this.#confirmOffer(offer, request, confirmDisclosure);
      return this.#withReadyAccount(this.signal, async ({ nonce, local }) => {
        if (operation.nonce !== nonce + 1) throw new AccountConflictError('account_state_changed');
        await this.#requireUnexecutedCreation(operation, this.signal);
        const delta = await this.multisigs.guardianClient.getDeltaProposal(this.id, operation.proposalId);
        this.#active();
        const built = await restoreSwapOfferProposal(this.client, this.account, local, operation.nonce,
          files, delta.deltaPayload.txSummary.data, this.tokenId);
        await this.#verifyRestoredCreation(operation, built, delta, this.signal);
        return this.#stageOffer(built, { restored: true });
      });
    }));
  }

  async #verifyRestoredCreation(operation: OperationHandle, built: { draft: ReviewedProposal; boundBlock: number; expiresAt: number },
    delta: DeltaObject, signal: AbortSignal) {
    this.#active(signal);
    if (operation.scanFrom !== built.boundBlock || operation.approvalExpiresAt !== built.expiresAt) {
      throw new PilotError('The saved operation does not match the approval window.');
    }
    await readMakerApproval(built.draft, delta, this.authority.signer);
    this.#active(signal);
    if (await this.#rpcTip() >= built.expiresAt) throw new PilotError('This creation approval expired. Check its status.');
    this.#active(signal);
    built.draft.published = true;
  }

  async #requireUnexecutedCreation(operation: OperationHandle, signal: AbortSignal) {
    this.#active(signal);
    const delta = await this.multisigs.guardianClient.getDelta(this.id, operation.nonce).catch(error => {
      if (error instanceof GuardianHttpError && error.code === 'delta_not_found') return undefined;
      throw error;
    });
    this.#active(signal);
    if (delta) throw new PilotError('Guardian has already recorded a delta at this nonce. Check the original operation.');
  }

  async #confirmOffer(offer: SwapAsset, request: SwapAsset, confirm: SwapOfferOptions<Mode>['confirmDisclosure']) {
    if (offer.faucetId === request.faucetId) throw new PilotError('Choose two different fungible assets for the swap.');
    if (typeof confirm !== 'function' || await whileActive(this.signal, () => confirm({
      action: 'swap-offer', accountId: this.id, offer, request,
      guardian: { url: this.#config.guardianUrl, receives: 'full-private-offer-and-signed-summary' },
      rpc: { url: this.#config.rpcUrl, receives: 'sync-queries-and-proven-transaction' },
      prover: { ...this.#config.prover }, validators: { receives: 'transaction-inputs' },
    }, this.signal)) !== true) throw new PilotError('Permission is required before sharing the private offer.');
    this.#active();
  }

  #stageOffer(built: Awaited<ReturnType<typeof buildSwapOfferProposal>>, source: MakerSource): SwapOfferReview {
    this.#active();
    const { draft, files, requestBytes, boundBlock, expiresAt, fee } = built;
    const operation = this.#operationFor(draft.proposal, boundBlock, expiresAt);
    const review: SwapOfferReview = Object.freeze({ kind: 'swap-offer', id: draft.proposal.id, operation, makerId: this.id,
      noteId: files.noteId, offer: files.offer, request: files.request, fee, feeFaucetId: this.tokenId, expiresAt });
    this.#review = { draft, review, intent: { kind: 'swap-offer', files, requestBytes, ...source }, lifetime: reviewLifetime() };
    return review;
  }

  /** Fill a standard private two-fungible SWAP. The caller reviews both sides before authorizing. */
  async prepareSwapFill({ noteId, noteBytes, confirmDisclosure, signal: caller, reusePendingProposal = true }: SwapFillOptions<Mode>): Promise<SwapFillReview> {
    const signal = caller ? AbortSignal.any([this.signal, caller]) : this.signal;
    const scoped = caller !== undefined || !reusePendingProposal;
    const check = () => this.#active(signal);
    check();
    const options = { noteId, noteBytes: Uint8Array.from(noteBytes), confirmDisclosure };
    const prepare = async () => {
      check();
      // Reconcile an earlier attempt with its own handle, outside a new order's disclosure.
      if (scoped && (this.#attempt || this.#review?.draft.publicationUnknown)) throw new AccountConflictError('account_busy');
      const offer = await prepareSwapOffer(this.client, this.#rpc, this.#config, this.id, options, signal);
      check();
      const intent = { kind: 'swap-fill', offer } as const;
      return this.#withReadyAccount(signal, async ({ nonce, local, localCommitment }) => {
        if (readBalance(local, offer.pay.faucetId) < offer.pay.amount) {
          throw new PilotError('Insufficient balance for the requested swap asset.');
        }
        const { draft, summary } = await this.#proposalFor(intent, nonce, localCommitment, reusePendingProposal, signal);
        try {
          check();
          const { proposal } = draft;
          const { boundBlockNum, expiresAt } = await verifyInputProposal(this.client, this.authority.signer, offer.noteId, proposal, summary, check);
          check();
          verifyPaymentAccount(summary, local, 'swap-fill');
          const fee = reviewSwapEffects(summary, this.id, this.tokenId, offer);
          const nativeChange = (offer.receive.faucetId === this.tokenId ? offer.receive.amount : 0n) -
            (offer.pay.faucetId === this.tokenId ? offer.pay.amount : 0n);
          if (readBalance(local, this.tokenId) + nativeChange < fee) throw new PilotError('Insufficient native balance to pay the transaction fee.');
          const operation = this.#operationFor(proposal, boundBlockNum, expiresAt);
          const review: SwapFillReview = Object.freeze({
            kind: 'swap-fill', id: proposal.id, operation, noteId: offer.noteId, makerId: offer.makerId,
            pay: offer.pay, receive: offer.receive, paybackNoteId: offer.paybackNoteId, paybackVisibility: 'private',
            fee, feeFaucetId: this.tokenId, expiresAt,
          });
          this.#review = { draft, review, intent, lifetime: reviewLifetime(caller) };
          return review;
        } finally { summary.free?.(); }
      });
    };
    return this.#prepareNote(signal, prepare, scoped);
  }

  cancelReview(reviewId: string): void {
    if (this.#review?.review.id === reviewId) {
      this.#review.lifetime.abort();
      this.#review = undefined;
    }
  }

  /** A host may require its saved order to match the handle before signing, publishing or broadcasting. */
  authorize(reviewId: string, operation: AbortSignal = this.signal, progress: Progress = this.progress,
    verifyCheckpoint?: OperationUpdate): Promise<void> {
    return this.#exclusive(() => {
      const current = this.#review;
      if (!current || current.review.id !== reviewId) throw new PilotError('Review the transaction again.');
      current.verifyCheckpoint ??= verifyCheckpoint;
      return this.#completeApproval(current, operation, progress, false);
    });
  }

  /** Reconcile an inconclusive publication using only the signature retained for this open review. */
  resumeSignedApproval(reviewId: string, operation: AbortSignal = this.signal, progress: Progress = this.progress,
    verifyCheckpoint?: OperationUpdate): Promise<void> {
    return this.#exclusive(async () => {
      const current = this.#review;
      const signed = current?.draft.signed;
      if (!current || current.review.id !== reviewId || current.draft.publicationUnknown !== true || signed?.id !== reviewId ||
          signed.txSummary !== current.draft.proposal.txSummary ||
          !signed.signatures.some(entry => entry.signerId.toLowerCase() === this.authority.signer.commitment.toLowerCase())) {
        throw new PilotError('No retained signed approval is available for this review. Check its status.');
      }
      current.verifyCheckpoint ??= verifyCheckpoint;
      try {
        // Guardian can fall back to wallet HTTP authentication even after it has recorded the spend approval.
        const signal = AbortSignal.any([this.signal, operation, current.lifetime.signal]);
        const check = () => { this.#active(); signal.throwIfAborted(); };
        await this.authority.readOnly(() => guardGuardianExecution(this.multisigs.guardianClient, check,
          () => this.#completeApproval(current, signal, progress, true)));
      } catch (error) {
        if (!(error instanceof ApprovalPublicationError && error.proposalId === reviewId)) this.cancelReview(reviewId);
        throw error;
      }
    });
  }

  async #completeApproval(current: PendingReview, operation: AbortSignal, progress: Progress, resuming: boolean): Promise<void> {
    const { draft, review, intent, verifyCheckpoint } = current;
    const { proposal } = draft;
    const signal = AbortSignal.any([this.signal, operation, current.lifetime.signal]);
    const check = () => { this.#active(); signal.throwIfAborted(); };
    check();
    if (!resuming) {
      if (intent.kind === 'swap-offer' && !intent.restored) {
        await whileActive(signal, () => intent.saveOfferFiles(copyOfferFiles(intent.files), signal));
        check();
      }
      if (intent.kind === 'private-send' && !intent.restored) {
        await whileActive(signal, () => intent.saveNoteFile(signal));
        check();
      }
      if (intent.kind === 'send' && intent.visibility === 'private') {
        if (!current.file) throw new PilotError('The verified private note file is unavailable.');
        const file = { ...current.file, bytes: current.file.bytes.slice() };
        await whileActive(signal, () => intent.saveNoteFile(file, signal));
        check();
      }
      await this.#saveOperation(review.operation, signal);
      check();
    }
    const readFailed = (error: unknown): never => { check(); throw approvalReadError(draft, error); };
    const suppliedClaim = intent.kind === 'claim' ? intent.authenticated : undefined;
    const isRecall = review.kind === 'recall';
    const verifyInput = suppliedClaim && ((active: AbortSignal) => checkClaimUnspent(this.#rpc, suppliedClaim, active).catch(error => {
      this.#active(active);
      if (isRecall && error instanceof PrivateClaimUnavailableError && error.reason === 'consumed') {
        throw new RecallUnavailableError(suppliedClaim.noteId, { reason: 'spent' });
      }
      throw error;
    }));
    const reclaim = intent.kind === 'send' ? intent.reclaimAtBlock : undefined;
    const requireReviewWindow = (height: number, funding: boolean) => {
      const pastRecovery = funding && reclaim !== undefined && height >= reclaim;
      if (!pastRecovery && (review.expiresAt === undefined || height < review.expiresAt)) return;
      if (this.#review === current) this.#review = undefined;
      throw new PilotError(pastRecovery
        ? 'The payment has reached its recovery block. Choose a later block and review it again.'
        : 'The review expired. Prepare the transaction again.');
    };
    const hasHeightLimit = review.expiresAt !== undefined || reclaim !== undefined;
    const needsPreflight = Boolean(verifyCheckpoint || verifyInput || hasHeightLimit);
    const checkConditions = async (active: AbortSignal, kind?: 'approval' | 'execution') => {
      this.#active(active);
      if (kind && hasHeightLimit) {
        const tip = await this.#rpcTip().catch(readFailed);
        this.#active(active);
        requireReviewWindow(tip, kind === 'approval');
      }
      if (verifyInput) await verifyInput(active).catch(readFailed);
      this.#active(active);
    };
    const verify = async (newApproval = false, active = signal) => {
      this.#active(active);
      if (verifyCheckpoint) await whileActive(active, () => verifyCheckpoint(review.operation, active)).catch(readFailed);
      await checkConditions(active, newApproval ? 'approval' : undefined);
    };
    // At HTTP dispatch only read Miden. A new authenticated Guardian read could supersede the
    // timestamp of the request that is about to be sent.
    const beforeDispatch = needsPreflight ? (kind: 'approval' | 'execution') => checkConditions(signal, kind) : undefined;
    const guardian = this.multisigs.guardianClient;
    const validateState = async (beforeWrite = false) => {
      const { pending, nonce, localCommitment, syncHeight } = await this.#sync({ signal }).catch(readFailed);
      if (nonce + 1 !== proposal.nonce || localCommitment !== draft.baseCommitment) {
        throw new AccountConflictError('account_state_changed');
      }
      if (pending) throw new AccountConflictError('account_busy');
      if (intent.kind === 'claim' || intent.kind === 'swap-fill') {
        const inputId = intent.kind === 'swap-fill' ? intent.offer.noteId : intent.note.id;
        const record = await this.client.notes.get(inputId).catch(readFailed);
        try {
          check();
          if (suppliedClaim && record?.isConsumed()) {
            if ('recall' in intent) throw new RecallUnavailableError(inputId, { reason: 'spent' });
            throw new PrivateClaimUnavailableError('consumed', inputId);
          }
          if (!record?.isAuthenticated() || record.isConsumed()) throw new PilotError('The reviewed input note is no longer available.');
        } finally { record?.free?.(); }
      }
      // The Guardian queue and note reads can outlast the height captured at the start of sync.
      const enforceFundingWindow = reclaim !== undefined && (!resuming || beforeWrite);
      const limit = enforceFundingWindow ? Math.min(reclaim, review.expiresAt ?? reclaim) : review.expiresAt;
      const tip = beforeWrite && limit !== undefined && syncHeight < limit
        ? await this.#rpcTip().catch(readFailed) : syncHeight;
      check();
      requireReviewWindow(Math.max(syncHeight, tip), enforceFundingWindow);
    };
    await validateState();
    let approved: Proposal;
    if ('requestBytes' in intent && intent.restored) {
      // A restored approval is read again. It must never fall back to collecting a fresh signature.
      approved = await this.authority.readOnly(async () => {
        await this.#requireUnexecutedCreation(review.operation, signal);
        const held = await this.multisigs.guardianClient.getDeltaProposal(this.id, proposal.id);
        const approval = await readMakerApproval(draft, held, this.authority.signer);
        await validateState(true);
        return approval;
      });
    } else {
      const publish = () => guardGuardianDispatch(guardian, check, beforeDispatch, () =>
        publishApproval(draft, this.account, guardian, this.authority.signer.commitment, check, async () => {
          if (verifyCheckpoint) await whileActive(signal, () => verifyCheckpoint(review.operation, signal)).catch(readFailed);
          await validateState(true);
          await verify(true);
        }));
      if (resuming) {
        approved = await publish();
      } else {
        notify(() => progress('signing'));
        const beforePrompt = needsPreflight ? (active: AbortSignal) => verify(true, active) : undefined;
        approved = await this.authority.approve(proposal.id, signal, publish, beforePrompt);
      }
    }
    if (approved.id !== review.id || approved.txSummary !== proposal.txSummary || !matchesIntent(approved.metadata, intent)) {
      throw new PilotError('The signed transaction differs from the one you reviewed.');
    }
    // A previously delivered approval can be reconciled without signing or publishing it again.
    if (verifyCheckpoint || verifyInput) await verify();
    check();
    notify(() => progress('proving'));
    check();
    this.#review = undefined;
    const attempt: Attempt = {
      operation: review.operation, verifyCheckpoint, verifyRecallInput: isRecall ? verifyInput : undefined,
      scanFrom: review.operation.scanFrom, canRetryProof: false,
      initialCommitment: draft.baseCommitment,
      inputNoteId: intent.kind === 'swap-fill' ? intent.offer.noteId : intent.kind === 'claim' ? intent.note.id : undefined,
    };
    this.#attempt = attempt;
    this.#receipt = undefined;
    this.#expired = false;
    const request = await guardGuardianDispatch(guardian, check, beforeDispatch, () => 'requestBytes' in intent
      ? this.#signedCreationRequest(proposal.id, intent.requestBytes, check)
      : this.authority.withExecutionSignal(signal, () => guardGuardianExecution(guardian, check,
        () => this.account.createTransactionProposalRequest(proposal.id), isRecall ? verify : undefined)));
    if (attempt.verifyRecallInput) await attempt.verifyRecallInput(signal);
    check();
    attempt.execution = await this.client.transactions.executeRequest(this.id, request);
    await this.#proveAndSubmit(attempt, signal, progress);
  }

  async #signedCreationRequest(id: string, bytes: Uint8Array, check: () => void) {
    // The multisig client re-executes this recipe and verifies the approvals before requesting Guardian's acknowledgement.
    const advice = await this.authority.readOnly(() => guardGuardianExecution(this.multisigs.guardianClient, check,
      () => this.account.prepareCustomExecution(id, bytes)));
    try {
      check();
      const request = TransactionRequest.deserialize(bytes);
      try { return request.extendAdviceMap(advice); } finally { request.free?.(); }
    } finally { advice.free?.(); }
  }

  async retryProof(signal: AbortSignal = this.signal, progress: Progress = this.progress): Promise<void> {
    const active = AbortSignal.any([this.signal, signal]);
    const check = () => this.#active(active);
    active.throwIfAborted();
    return this.#exclusive(async () => {
      check();
      await this.authority.readOnly(() => guardGuardianRead(this.multisigs.guardianClient, check, () => this.#sync({ signal: active })));
      check();
      const attempt = this.#attempt;
      if (!attempt?.canRetryProof) throw new PilotError('This proof is no longer eligible for retry. Refresh the transaction status.');
      notify(() => progress('proving'));
      check();
      await this.#proveAndSubmit(attempt, active, progress);
    });
  }

  /** Resend this session's original proof once after an inconclusive submission. The snapshot supplies its ID and expiry. */
  retrySubmission(expectedTxId: string, signal: AbortSignal = this.signal, progress: Progress = this.progress): Promise<void> {
    const active = AbortSignal.any([this.signal, signal]);
    return this.#exclusive(async () => {
      const check = () => this.#active(active);
      check();
      const attempt = this.#attempt;
      const submission = attempt?.submission;
      if (!attempt || !submission || submission.txId !== expectedTxId) throw new PilotError('No matching transaction is available to resend in this session.');
      const requireEligible = () => {
        check();
        if (this.#receipt?.proposalId === attempt.operation.proposalId) throw new PilotError('This proposal has already been confirmed. Check its receipt.');
        if (this.#attempt !== attempt || attempt.submission !== submission || !submission.eligible) {
          throw new PilotError('This transaction cannot be resent. Check its status.');
        }
      };
      const checkTip = async () => {
        const tip = await this.#rpcTip();
        check();
        if (tip >= submission.txExpiresAt) {
          attempt.submission = undefined;
          throw new PilotError('The original proof expired. Check the transaction status.');
        }
        if (tip < attempt.scanFrom - 1) {
          submission.eligible = false;
          throw new PilotError('The RPC head is behind the scanned transaction history. Check its status.');
        }
        return tip;
      };
      // Re-read the complete inclusion window. A restored handle alone never carries a proof.
      await this.authority.readOnly(() => this.#sync({ forResubmission: true, signal: active }));
      requireEligible();
      const tip = await checkTip();
      const needsCatchUp = tip >= attempt.scanFrom;
      if (needsCatchUp) {
        // The next sync rechecks the input and account and scans from the existing cursor.
        await this.authority.readOnly(() => this.#sync({ signal: active }));
        requireEligible();
        if (attempt.scanFrom <= tip) {
          submission.eligible = false;
          throw new PilotError('The account has not synchronized through the observed block. Check the transaction status.');
        }
      }
      if (attempt.inputNoteId) {
        // A different account may have consumed this note above the local note store's sync height.
        const note = await this.client.notes.get(attempt.inputNoteId);
        const hex = note?.nullifier();
        note?.free?.();
        if (!hex) throw new PilotError('Cannot check the input note. Refresh the transaction status.');
        const nullifier = Word.fromHex(hex);
        try {
          const height = await this.#rpc.getNullifierCommitHeight(nullifier, attempt.operation.scanFrom);
          if (height !== undefined) {
            attempt.submission = undefined;
            throw new PilotError('The input note was already consumed. Check the transaction status.');
          }
        } finally { nullifier.free?.(); }
      }
      // The chain can advance during either check. Reuse the identical proof only within its lifetime.
      const verify = attempt.verifyCheckpoint;
      if (verify) await whileActive(active, () => verify(attempt.operation, active));
      check();
      if (needsCatchUp || attempt.inputNoteId || verify) await checkTip();
      check();
      notify(() => progress('submitting'));
      if (verify) await whileActive(active, () => verify(attempt.operation, active));
      if (attempt.verifyRecallInput) await attempt.verifyRecallInput(active);
      check();
      // Spend the single retry before crossing the network, including if its acknowledgement is lost.
      attempt.submission = undefined;
      // Either delivery may be indexed later. Keep the original window for the next receipt read.
      attempt.scanFrom = attempt.operation.scanFrom;
      const accepted = await submission.proof.submit();
      this.#active();
      await accepted.apply();
      this.#active();
      notify(() => progress('confirming'));
    });
  }

  async #rpcTip(): Promise<number> {
    const tip = await this.#rpc.getBlockHeaderByNumber();
    try { return tip.blockNum(); } finally { tip.free?.(); }
  }

  async #saveOperation(operation: OperationHandle, signal: AbortSignal): Promise<void> {
    const save = this.onOperationUpdate;
    if (save) await whileActive(signal, () => save(operation, signal));
  }

  async #proveAndSubmit(attempt: Attempt, signal: AbortSignal, progress: Progress): Promise<void> {
    const check = () => { this.#active(); signal.throwIfAborted(); };
    const execution = attempt.execution;
    if (!execution) throw new Error('Execute the transaction locally before proving it.');
    if (attempt.verifyRecallInput) await attempt.verifyRecallInput(signal);
    check();
    const prover = this.#config.prover;
    const proof = prover.mode === 'local'
      ? await proveLocally(execution, signal)
      : await execution.prove({ prover: TransactionProver.newRemoteProver(prover.url, 35_000n) });
    check();
    const expiration = proof.proof.expirationBlockNumber();
    const txId = execution.id.toHex();
    const operation = Object.freeze({ ...attempt.operation, txId, txExpiresAt: expiration });
    await this.#saveOperation(operation, signal);
    check();
    // A slow store can outlast the proof. A slow height lookup can outlast the reservation.
    const verify = attempt.verifyCheckpoint;
    if (verify) await whileActive(signal, () => verify(operation, signal));
    check();
    if (await this.#rpcTip() >= expiration) throw new PilotError('The proof expired before submission.');
    check();
    notify(() => progress('submitting'));
    if (verify) await whileActive(signal, () => verify(operation, signal));
    if (attempt.verifyRecallInput) await attempt.verifyRecallInput(signal);
    check();
    attempt.operation = operation;
    attempt.execution = undefined;
    attempt.canRetryProof = false;
    const submission = await proof.submit().catch((error: unknown) => {
      // Web SDK 0.19.0 conveys Rust's SubmissionOutcomeUnknown in the error chain, without a JS code.
      // An unrecognized failure stays available for ordinary receipt tracking.
      if (this.#attempt === attempt && !signal.aborted && error instanceof Error &&
          error.message.startsWith(`failed to submit proven transaction: submission of transaction ${txId} came back without a definite outcome,`)) {
        attempt.submission = { proof, txId, txExpiresAt: expiration, eligible: false };
      }
      throw error;
    });
    await submission.apply();
    this.#active();
    notify(() => progress('confirming'));
  }

  #active(signal?: AbortSignal): void {
    this.authority.assertActive();
    signal?.throwIfAborted();
  }

  // A canceled caller can leave immediately. The store stays exclusive until native work drains.
  // Only the unscoped legacy path can recover an existing proposal with wallet authorization.
  #prepareNote<T>(signal: AbortSignal, prepare: () => Promise<T>, scoped = true): Promise<T> {
    const check = () => this.#active(signal);
    return whileActive(signal, () => this.#prepareReview(() => scoped
      ? this.authority.readOnly(() => guardNotePreparation(this.client, this.multisigs.guardianClient, check, prepare))
      : prepare(), signal));
  }

  #prepareReview<T>(prepare: () => Promise<T>, drainOnAbort?: AbortSignal): Promise<T> {
    return this.#exclusive(() => {
      const current = this.#review;
      if (current?.lifetime.signal.aborted && !current.draft.signed) this.cancelReview(current.review.id);
      else if (current && (current.intent.kind === 'private-send' || current.review.kind === 'recall' ||
          (current.intent.kind === 'send' && current.intent.reclaimAtBlock !== undefined))) {
        throw new AccountConflictError('account_busy');
      }
      return prepare();
    }, { drainOnAbort });
  }

  #exclusive<T>(operation: () => Promise<T>, options?: ForegroundOptions): Promise<T> {
    return this.#observer.exclusive(operation, options).catch(error => {
      if (!options?.preserveOutcomeOnClose) this.signal.throwIfAborted();
      if (error instanceof GuardianHttpError) {
        if (error.code === 'conflict_pending_delta') throw new AccountConflictError('account_busy', error);
        if (error.code === 'commitment_mismatch') throw new AccountConflictError('account_state_changed', error);
      }
      throw error;
    });
  }

  async #recoverPublicNotes(): Promise<void> {
    const report = await this.account.recoverNotes({ transportDrain: false, proposalImport: false });
    this.#recoveryIncomplete = report.problems.length > 0 || Boolean(report.backfill?.retryable);
  }

  async #confirmPrivate(action: 'send' | 'claim', recipientId: string, faucetId: string, amount: bigint, confirm?: ConfirmPrivateDisclosure<Mode>,
    noteId?: string, signal = this.signal) {
    const disclosure: PrivateNoteDisclosure<Mode> = {
      action, accountId: this.id, recipientId, faucetId, amount, noteId,
      guardian: { url: this.#config.guardianUrl, receives: action === 'send' ? 'payment-details-and-salt' : 'full-input-note' },
      prover: { ...this.#config.prover },
      rpc: { url: this.#config.rpcUrl, receives: 'sync-queries-and-proven-transaction',
        noteLookup: action === 'send' ? 'output-note-id' : 'input-note-id-if-needed' },
      validators: { receives: 'transaction-inputs' },
    };
    if (typeof confirm !== 'function' || await whileActive(signal, () => confirm(disclosure, signal)) !== true) {
      throw new PilotError('Permission is required before sharing private note data with the selected providers.');
    }
    this.#active(signal);
  }

  #proposalFor(intent: StandardIntent, nonce: number, commitment: string, reusePending = true, signal: AbortSignal) {
    // A native reopen may recover the same published approval after a lost response.
    const retainedId = intent.kind === 'send' && this.#review?.draft.publicationUnknown ? this.#review.review.id : undefined;
    return selectProposal({
      client: this.client, guardian: this.multisigs.guardianClient, account: this.account, rpc: this.#rpc,
      signer: this.authority.signer, signal, check: () => this.#active(signal),
    }, intent, nonce, commitment, reusePending, retainedId);
  }

  #operationFor(proposal: Proposal, scanFrom: number, approvalExpiresAt?: number): OperationHandle {
    return Object.freeze({
      version: 1, network: 'testnet', guardianCommitment: this.account.guardianCommitment.toLowerCase(),
      accountId: this.id, proposalId: proposal.id, nonce: proposal.nonce, scanFrom, approvalExpiresAt,
    });
  }

  #prepare(intent: RecallableSendIntent, reusePendingProposal: boolean, caller?: AbortSignal): Promise<RecallableSendReview>;
  #prepare(intent: RecallIntent, reusePendingProposal: boolean, caller?: AbortSignal): Promise<RecallReview>;
  #prepare(intent: PrivateClaimIntent, reusePendingProposal: boolean, caller?: AbortSignal): Promise<PrivateFungibleClaimReview>;
  #prepare(intent: NonFungibleClaimIntent, reusePendingProposal: boolean, caller?: AbortSignal): Promise<PrivateNonFungibleClaimReview>;
  #prepare(intent: PaymentIntent, reusePendingProposal?: boolean, caller?: AbortSignal): Promise<Review>;
  async #prepare(intent: PaymentIntent | PrivateClaimIntent | NonFungibleClaimIntent | RecallIntent, reusePendingProposal?: boolean, caller?: AbortSignal):
    Promise<Review | RecallableSendReview | RecallReview | PrivateFungibleClaimReview | PrivateNonFungibleClaimReview> {
    const signal = caller ? AbortSignal.any([this.signal, caller]) : this.signal;
    this.#active(signal);
    return this.#withReadyAccount(signal, async ({ nonce, local, localCommitment }) => {
      const balance = (id: string) => readBalance(local, id);
      if (intent.kind === 'send' && intent.amount > balance(intent.faucetId)) throw new PilotError('Insufficient balance.');
      const { draft, summary } = await this.#proposalFor(intent, nonce, localCommitment, reusePendingProposal, signal);
      try {
        this.#active(signal);
        const { proposal } = draft;
        const noteId = intent.kind !== 'send' ? intent.note.id : intent.reclaimAtBlock !== undefined
          ? verifyRecallableFundingOutput(summary, { senderId: this.id, recipientId: intent.recipient, faucetId: intent.faucetId,
            amount: intent.amount, reclaimAtBlock: intent.reclaimAtBlock }) : await this.account.getP2idNoteId(proposal);
        this.#active(signal);
        if (intent.kind === 'claim' && intent.authenticated) {
          await verifyInputProposal(this.client, this.authority.signer, noteId, proposal, summary, () => this.#active(signal));
          this.#active(signal);
        }
        verifyPaymentAccount(summary, local, intent.kind);
        let nativeChange = 0n, fee: bigint;
        if ('asset' in intent) {
          fee = reviewNonFungibleClaimEffects(summary, { accountId: this.id, feeFaucetId: this.tokenId,
            inputId: noteId, inclusion: intent.authenticated.inclusion, asset: intent.asset });
        } else {
          const changes: readonly (readonly [string, bigint])[] = intent.kind === 'send' ? [[intent.faucetId, -intent.amount]]
            : (intent.authenticated ? intent.assets : [intent.note]).map(asset => [asset.faucetId, asset.amount] as const);
          fee = reviewFungibleEffects(summary, { accountId: this.id, feeFaucetId: this.tokenId, changes,
            inputId: intent.kind === 'claim' ? noteId : undefined, outputId: intent.kind === 'send' ? noteId : undefined,
            inclusion: intent.kind === 'claim' ? intent.authenticated?.inclusion : undefined });
          nativeChange = changes.find(([id]) => id === this.tokenId)?.[1] ?? 0n;
        }
        if (balance(this.tokenId) + nativeChange < fee) throw new PilotError('Insufficient native balance to pay the transaction fee.');
        const expiresAt = summaryApprovalExpirationBlockNum(summary);
        const bound = signedSummaryAnchor(summary).block;
        const common = { id: proposal.id, fee, feeFaucetId: this.tokenId, expiresAt, operation: this.#operationFor(proposal, bound, expiresAt) };
        let file: PrivateNoteFile | undefined;
        let review: Review | RecallableSendReview | RecallReview | PrivateFungibleClaimReview | PrivateNonFungibleClaimReview;
        if ('recall' in intent) {
          const { recipientId, reclaimAtBlock, faucetId, amount, txId, block } = intent.recall;
          if (bound < reclaimAtBlock || expiresAt === undefined) throw new PilotError('The proposal is outside the recovery window.');
          review = Object.freeze({ ...common, kind: 'recall', visibility: 'public', expiresAt, noteId,
            senderId: this.id, recipientId, reclaimAtBlock, faucetId, amount, funding: Object.freeze({ txId, block }) });
        } else if (intent.kind === 'claim') {
          review = intent.authenticated
            ? Object.freeze({ ...common, kind: 'claim', visibility: 'private', noteId, senderId: intent.authenticated.senderId,
              recipientId: this.id, ...('asset' in intent ? { asset: intent.asset } : { assets: intent.assets }) })
            : Object.freeze({ ...common, kind: 'claim', visibility: intent.note.visibility, noteId,
              faucetId: intent.note.faucetId, amount: intent.note.amount });
        } else {
          const { faucetId, amount } = intent;
          const payment = { ...common, kind: 'send' as const, recipient: testnetAddress(intent.recipient), faucetId, amount };
          if (intent.reclaimAtBlock !== undefined) {
            validateReclaimAtBlock(intent.reclaimAtBlock, bound);
            if (expiresAt === undefined) throw new PilotError('The recallable payment must have a signed approval expiry.');
            review = Object.freeze({ ...payment, visibility: 'public', expiresAt, noteId, senderId: this.id,
              recipientId: intent.recipient, reclaimAtBlock: intent.reclaimAtBlock });
          } else if (intent.visibility === 'private') {
            if (draft.noteFile && draft.noteFile.id !== noteId) throw new PilotError('The private note file has a different ID.');
            const bytes = draft.noteFile?.bytes ?? (caller
              ? await pendingPrivateP2idFile(this.client, this.id, intent, summary, noteId, signal)
              : Uint8Array.from(await this.account.exportP2idNoteToBytes(proposal)));
            file = { proposalId: proposal.id, noteId, senderId: this.id, recipientId: intent.recipient, faucetId, amount, bytes };
            review = Object.freeze({ ...payment, visibility: 'private', noteId });
          } else {
            review = Object.freeze({ ...payment, visibility: 'public' });
          }
        }
        this.#active(signal);
        this.#review = { draft, review, intent, file, lifetime: reviewLifetime(caller) };
        return review;
      } finally { summary.free?.(); }
    });
  }

  #sync(options: SyncOptions = {}) {
    return this.#withSync(options, state => state);
  }

  #withReadyAccount<T>(signal: AbortSignal, use: (account: ReadyAccount) => Promise<T>): Promise<T> {
    return this.#withSync({ signal }, ({ pending, nonce, localCommitment }, local) => {
      this.#active(signal);
      if (pending) throw new AccountConflictError('account_busy');
      if (!local || !localCommitment) throw new PilotError('Account unavailable. Try again in a moment.');
      return use({ nonce, local, localCommitment });
    });
  }

  /** The browser owns these WASM handles until the last asynchronous account check finishes. */
  async #withSync<T>(
    { fetchPrivateNotes = false, forResubmission = false, signal = this.signal }: SyncOptions,
    read: (state: SyncedState, local?: Account) => T | Promise<T>,
  ): Promise<T> {
    const summary = await (fetchPrivateNotes ? this.client.sync() : this.client.syncChain());
    const syncHeight = withNoteHandles(own => own(summary).blockNum());
    signal.throwIfAborted();
    await this.account.syncState();
    signal.throwIfAborted();
    const guardian = this.multisigs.guardianClient;
    const preflight = fetchPrivateNotes ? undefined : await guardian.getCanonicalNonce(this.id);
    signal.throwIfAborted();
    const tail = await guardian.getStateTail(this.id);
    signal.throwIfAborted();
    const local = await this.client.accounts.get(this.id);
    try {
      signal.throwIfAborted();
      const localNonce = local ? withNoteHandles(own => Number(own(local.nonce()).asInt())) : undefined;
      const localCommitment = local ? withNoteHandles(own => own(local.to_commitment()).toHex()) : undefined;
      // An empty tail is the canonical state. A matching commitment binds the nonce too.
      const matchesTail = fetchPrivateNotes && !tail.queue.length && localNonce !== undefined &&
        Number.isSafeInteger(localNonce) && localCommitment === canonicalWord(tail.state.commitment);
      const canonical = preflight ?? (matchesTail
        ? { nonce: localNonce, commitment: tail.state.commitment }
        : await guardian.getCanonicalNonce(this.id));
      const nonce = localNonce ?? canonical.nonce;
      signal.throwIfAborted();
      await this.#reconcile(canonical, localCommitment, forResubmission);
      const pending = tail.queue.length > 0 || !tail.acceptsSubmissions || nonce !== canonical.nonce ||
        localCommitment !== canonicalWord(canonical.commitment) || Boolean(this.#attempt);
      return await read({ nonce, pending, localCommitment, canonical, syncHeight }, local ?? undefined);
    } finally { local?.free?.(); }
  }

  #recordConfirmation(attempt: Attempt | undefined, operation: OperationHandle, receipt: Receipt): void {
    if (!attempt || this.#attempt !== attempt) return;
    const active = attempt.operation;
    if (!sameReviewedOperation(active, operation) || active.proposalId !== receipt.proposalId ||
        active.txId !== operation.txId || active.txExpiresAt !== operation.txExpiresAt) return;
    this.#receipt = { ...receipt };
    this.#attempt = undefined;
  }

  async #reconcile(canonical: { nonce: number; commitment: string }, localCommitment: string | undefined, forResubmission: boolean): Promise<void> {
    const attempt = this.#attempt;
    if (!attempt) return;
    const canonicalNonce = canonical.nonce;
    const localTip = await this.client.getSyncHeight();
    const tip = forResubmission ? await this.#rpcTip() : localTip;
    const operation = attempt.operation;
    const previouslyScanned = attempt.scanFrom - 1;
    // Only this in-memory attempt observed execution.id directly before submitting.
    const { delta, chain, result } = await inspectOperation(
      operation, this.multisigs.guardianClient, this.#rpc, forResubmission ? operation.scanFrom : attempt.scanFrom, { tip, canonicalNonce },
    );
    if (chain && chain.block === undefined) attempt.scanFrom = chain.scannedThrough + 1;
    if (result.status === 'confirmed') {
      this.#recordConfirmation(attempt, operation, result.receipt);
    } else if (result.status === 'expired' || result.status === 'replaced') {
      this.#expired = result.status === 'expired';
      this.#attempt = undefined;
    } else if (!operation.txId && delta !== undefined && (delta?.proposalId !== operation.proposalId || delta.status === 'discarded' ||
        (operation.approvalExpiresAt !== undefined && tip >= operation.approvalExpiresAt))) {
      // This client did not broadcast. Future prepares still check the authoritative queue.
      this.#attempt = undefined;
    } else {
      attempt.canRetryProof = Boolean(attempt.execution && !operation.txId && delta?.proposalId === operation.proposalId &&
        delta.status === 'candidate' && canonicalNonce + 1 === operation.nonce);
      const submission = attempt.submission;
      if (!submission) return;
      submission.eligible = false;
      if (tip >= submission.txExpiresAt || localTip >= submission.txExpiresAt) {
        attempt.submission = undefined;
        return;
      }
      const candidate = delta?.proposalId === operation.proposalId && delta.status === 'candidate';
      const scannedToTip = chain?.scannedThrough === tip && chain.block === undefined &&
        tip >= Math.max(localTip, operation.scanFrom, previouslyScanned);
      const sameAccount = canonicalNonce + 1 === operation.nonce && canonicalWord(canonical.commitment) === attempt.initialCommitment &&
        localCommitment === attempt.initialCommitment;
      if (!candidate || !scannedToTip || !sameAccount) return;
      // Another account can consume the offer without changing this account's nonce.
      const note = attempt.inputNoteId ? await this.client.notes.get(attempt.inputNoteId) : undefined;
      try { submission.eligible = !attempt.inputNoteId || Boolean(note?.isAuthenticated() && !note.isConsumed()); }
      finally { note?.free?.(); }
    }
  }
}
