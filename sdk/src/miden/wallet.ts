import { createSessionStore } from '#session-store';
import { Endpoint, MidenClient, RpcClient } from '@miden-sdk/miden-sdk';
import { GuardianHttpError, type HistoryOptions, type HistoryPage, type Signer } from '@openzeppelin/guardian-client';
import { MultisigClient, type Multisig } from '@openzeppelin/miden-multisig-client';
import { sessionSignal, whileActive } from '../lifetime.ts';
import { notify } from './account/notifications.ts';
import { AccountObserver, type ForegroundOptions } from './account/observer.ts';
import { openAccount } from './account/open.ts';
import { AccountState } from './account/state.ts';
import type { AccountSelection, AccountSnapshot, NoteFaucets, Progress, WatchAccountOptions } from './account/types.ts';
import { accountId, testnetAddress } from './address.ts';
import { validateAmount } from './amount.ts';
import {
  CandidateRecovery, type CandidateAbandonmentCheckpoint, type CandidateAbandonmentOptions, type CandidateAbandonmentRequest,
  type CandidateAbandonmentStatus, type ExpiredCandidateInspection, type ExpiredCandidateReview,
} from './candidate-recovery/index.ts';
import { AccountConflictError, PilotError } from './errors.ts';
import { createAccountAuthority } from './guardian/authority.ts';
import { guardGuardianRead, guardNotePreparation } from './guardian/client-compat.ts';
import { midenTestnet, snapshotNetwork, type MidenNetwork } from './network.ts';
import { importPrivateP2id } from './notes/private.ts';
import type {
  ConfirmPrivateDisclosure, PrivateClaimOptions, PrivateClaimReview, PrivateFungibleClaimOptions, PrivateFungibleClaimReview,
  PrivateNonFungibleClaimOptions, PrivateNonFungibleClaimReview, PrivateNoteImport,
} from './notes/types.ts';
import { readOperationDelta } from './operation-recovery/chain.ts';
import { readOperationHandle } from './operation-recovery/handle.ts';
import { readPrivateSendFile } from './operation-recovery/private-receipt.ts';
import { publicPaymentOutput } from './operation-recovery/public-output.ts';
import type {
  PrivateSendReceipt, PrivateSendReceiptOptions, PublicPaymentOutput, PublicPaymentOutputOptions,
} from './operation-recovery/receipts.ts';
import type { OperationHandle, OperationStatus, OperationUpdate } from './operation-recovery/types.ts';
import type { SendOptions } from './payments/send-options.ts';
import type {
  PrivateFungibleSendOptions, PrivateFungibleSendReview, PrivateNonFungibleSendOptions, PrivateNonFungibleSendReview,
  RecallOptions, RecallReview, RecallableSendOptions, RecallableSendReview, RestoreSignedPrivateFungibleSendOptions,
  RestoreSignedPrivateNonFungibleSendOptions, Review,
} from './payments/types.ts';
import { ReviewApproval } from './proposals/approval.ts';
import type { Preparation } from './proposals/preparation.ts';
import {
  assertLocalProvingAvailable, proverDisclosure, readProvingMode, type ProvingMode, type ProvingServices,
} from './proving/policy.ts';
import { isSwapCreation } from './swaps/maker.ts';
import { importSwapReturn } from './swaps/return.ts';
import type {
  RestoreSwapOfferOptions, SwapFillOptions, SwapFillReview, SwapOfferOptions, SwapOfferReview, SwapReturnImport,
  SwapReturnOptions,
} from './swaps/types.ts';
import { TransactionLifecycle } from './transactions/lifecycle.ts';
import * as payments from './payments/index.ts';
import * as swaps from './swaps/prepare.ts';

export type MidenPilotConfig = MidenNetwork;

type SessionStore = Awaited<ReturnType<typeof createSessionStore>>;

async function releaseStore(client: MidenClient | undefined, store: SessionStore | undefined): Promise<void> {
  try { await client?.[Symbol.asyncDispose](); }
  finally { await store?.remove(); }
}

type OpenPreferences = AccountSelection & { signal?: AbortSignal; onClose?: () => void; onOperationUpdate?: OperationUpdate; noteFaucets?: NoteFaucets };
type SessionConfig<Mode extends ProvingMode> = MidenPilotConfig & ProvingServices<Mode> & { readonly proving: Mode };

/** A single authenticated, disposable account client. The caller owns the session lifetime. */
export class MidenPilotWallet<Mode extends ProvingMode = 'remote'> {
  readonly #config: SessionConfig<Mode>;
  readonly id: string;
  readonly address: string;
  readonly tokenId: string;
  readonly #approvals: ReviewApproval;
  readonly #preparation: Preparation<Mode>;
  readonly #candidateRecovery: CandidateRecovery;
  readonly #transactions: TransactionLifecycle;
  readonly #observer: AccountObserver<AccountSnapshot>;
  #closing?: Promise<void>;
  readonly #accountState: AccountState;
  readonly #rpc: RpcClient;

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
    onOperationUpdate?: OperationUpdate,
    noteFaucets?: 'all' | ReadonlySet<string>,
  ) {
    this.#config = config;
    this.id = account.accountId;
    this.address = testnetAddress(this.id);
    this.tokenId = accountId(config.tokenId);
    this.#rpc = new RpcClient(new Endpoint(config.rpcUrl));
    this.#transactions = new TransactionLifecycle({
      client, guardian: multisigs.guardianClient, rpc: this.#rpc, prover: config.prover,
      check: signal => this.#active(signal), onOperationUpdate,
    });
    this.#accountState = new AccountState({
      account, authority, client, guardian: multisigs.guardianClient, rpc: this.#rpc, transactions: this.#transactions,
      address: this.address, tokenId: this.tokenId, noteFaucets,
    });
    this.#approvals = new ReviewApproval({
      notes: client.notes, account, authority, guardian: multisigs.guardianClient, rpc: this.#rpc,
      transactions: this.#transactions, sync: signal => this.#accountState.sync({ signal }), check: signal => this.#active(signal),
    });
    this.#observer = new AccountObserver(authority, () => this.#accountState.snapshot());
    this.#preparation = {
      id: this.id, tokenId: this.tokenId, client, account, guardian: multisigs.guardianClient, rpc: this.#rpc, config, authority,
      accountState: this.#accountState, approvals: this.#approvals, transactions: this.#transactions,
      check: signal => this.#active(signal),
      prepareNote: (signal, prepare, scoped) => this.#prepareNote(signal, prepare, scoped),
      prepareReview: prepare => this.#prepareReview(prepare),
    };
    this.#candidateRecovery = new CandidateRecovery({
      accountId: this.id, accountState: this.#accountState, authority, guardian: multisigs.guardianClient,
      guardianUrl: config.guardianUrl, rpc: this.#rpc, check: signal => this.#active(signal),
      read: action => this.#observer.read(action), exclusive: (action, options) => this.#exclusive(action, options),
    });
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
      if (wallet.recovered) await wallet.#accountState.recoverPublicNotes();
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
    this.#candidateRecovery.close();
    this.#transactions.close();
    this.signal.removeEventListener('abort', this.#onAbort);
    this.#closing = (async () => {
      await this.#observer.drain();
      await releaseStore(this.client, this.store);
    })();
    // Publish the shared close promise before abort listeners can reenter the session.
    this.authority.close();
    this.#approvals.close();
    // Logout signs with this device's captured grant and can run while a WASM request drains.
    void this.multisigs.endSession().catch(() => false);
    this.multisigs.guardianClient.setSession(null);
    if (this.onClose) notify(this.onClose);
    return this.#closing;
  }

  /** Read the canonical fungible vault for this account, without discovering notes or reconciling proposals. */
  async getFungibleBalances({ signal: caller }: { signal?: AbortSignal } = {}): Promise<{ faucetId: string; amount: string }[]> {
    const signal = sessionSignal(this.signal, caller);
    const check = () => this.#active(signal);
    return whileActive(signal, () => this.#observer.read(async () => {
      check();
      if (this.#transactions.pending || this.#approvals.signed) throw new AccountConflictError('account_busy');
      const guardian = this.multisigs.guardianClient;
      return guardGuardianRead(guardian, check, () => this.#accountState.fungibleBalances(check));
    }));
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

  /** Read an operation saved by this app, including from an earlier browser session. */
  async getOperationStatus(saved: OperationHandle): Promise<OperationStatus> {
    this.#active();
    const operation = this.#readOperation(saved);
    return this.#observer.read(() => this.#transactions.status(operation));
  }

  /** Inspect the original proposal, including from a handle saved on an earlier device. */
  inspectExpiredCandidate(saved: OperationHandle, options: { signal?: AbortSignal } = {}): Promise<ExpiredCandidateInspection> {
    return this.#candidateRecovery.inspect(saved, options);
  }

  /** The wallet owner can request quarantine once for a review issued by this session. */
  requestCandidateAbandonment(review: ExpiredCandidateReview, options: CandidateAbandonmentOptions): Promise<CandidateAbandonmentRequest> {
    return this.#candidateRecovery.requestAbandonment(review, options);
  }

  /** Check a portable request without obtaining another owner signature. */
  getCandidateAbandonment(saved: CandidateAbandonmentCheckpoint, options: { signal?: AbortSignal } = {}): Promise<CandidateAbandonmentStatus> {
    return this.#candidateRecovery.status(saved, options);
  }

  /** Return the public P2ID from this payer's exact included transaction, including after its recipient claims it. */
  async getPublicPaymentOutput({
    operation: saved, txId, recipientId, faucetId, amount, signal: caller,
  }: PublicPaymentOutputOptions): Promise<PublicPaymentOutput | null> {
    const signal = sessionSignal(this.signal, caller);
    const check = () => this.#active(signal);
    check();
    const operation = this.#readOperation(saved);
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
    const signal = sessionSignal(this.signal, caller);
    const check = () => this.#active(signal);
    check();
    const operation = this.#readOperation(saved);
    const file = readPrivateSendFile(backup, operation);
    return whileActive(signal, () => this.#observer.read(() =>
      this.#transactions.privateReceipt(operation, file, this.tokenId, check)));
  }

  /** Check that the selected offer was funded by this exact canonical creation. Guardian receives only the account and nonce. */
  async verifySwapOfferCreation(saved: OperationHandle, noteId: string): Promise<boolean> {
    this.#active();
    const operation = this.#readOperation(saved);
    if (typeof noteId !== 'string' || !/^0x[0-9a-f]{64}$/i.test(noteId)) throw new PilotError('Supply the original swap note ID.');
    return this.#observer.read(async () => (await readOperationDelta(this.multisigs.guardianClient, operation, (delta, summary, proposalId) =>
      delta.status.status === 'canonical' && proposalId === operation.proposalId &&
      isSwapCreation(summary, this.id, noteId.toLowerCase(), this.tokenId))) === true);
  }

  prepareSend(input: SendOptions<Mode>): Promise<Review>;
  prepareSend(recipient: string, amount: string): Promise<Review>;
  prepareSend(value: string | SendOptions<Mode>, amount?: string): Promise<Review> {
    return payments.prepareSend(this.#preparation, value, amount);
  }

  importPrivateNote(bytes: Uint8Array, expectedNoteId: string, { faucetId: requested }: { faucetId?: string } = {}): Promise<PrivateNoteImport> {
    const copy = Uint8Array.from(bytes);
    return this.#exclusive(() => {
      const faucetId = requested === undefined ? this.tokenId : accountId(requested);
      return importPrivateP2id(this.client, this.#rpc, this.id, faucetId, copy, expectedNoteId, this.signal);
    });
  }

  /** Fund a public USDCx note that the sender may consume from an absolute Miden block. */
  prepareRecallableSend(options: RecallableSendOptions): Promise<RecallableSendReview> {
    return payments.prepareRecallableSend(this.#preparation, options);
  }

  /** Recover this sender's exact, still available public note after its reference height. */
  prepareRecall(options: RecallOptions): Promise<RecallReview> {
    return payments.prepareRecall(this.#preparation, options);
  }

  /** Inspect a supplied P2ID, ask before an account or note lookup, then review its authenticated credit and fee. */
  preparePrivateClaim(options: PrivateClaimOptions<Mode>): Promise<PrivateClaimReview> {
    return payments.preparePrivateClaim(this.#preparation, options);
  }

  /** Claim every fungible asset in one original private P2ID with one approval. */
  preparePrivateFungibleClaim(options: PrivateFungibleClaimOptions<Mode>): Promise<PrivateFungibleClaimReview> {
    return payments.preparePrivateFungibleClaim(this.#preparation, options);
  }

  /** Claim one exact non-fungible asset from an authenticated private P2ID. */
  preparePrivateNonFungibleClaim(options: PrivateNonFungibleClaimOptions<Mode>): Promise<PrivateNonFungibleClaimReview> {
    return payments.preparePrivateNonFungibleClaim(this.#preparation, options);
  }

  /** Locate and import a funded offer's private return using only the maker's saved files. */
  async importSwapReturn({ noteId, offerFile, returnFile, confirmDisclosure }: SwapReturnOptions): Promise<SwapReturnImport> {
    const options = { noteId, offerFile: Uint8Array.from(offerFile), returnFile: Uint8Array.from(returnFile), confirmDisclosure };
    return this.#exclusive(() => this.authority.readOnly(() =>
      importSwapReturn(this.client, this.#rpc, this.#config, this.id, options, this.signal)));
  }

  prepareClaim(noteId: string, options: { faucetId?: string; confirmDisclosure?: ConfirmPrivateDisclosure<Mode> } = {}): Promise<Review> {
    return payments.prepareClaim(this.#preparation, noteId, options);
  }

  /** Fund one standard private P2ID for a single recipient. Each new preparation creates a distinct note. */
  preparePrivateFungibleSend(options: PrivateFungibleSendOptions<Mode>): Promise<PrivateFungibleSendReview> {
    return payments.preparePrivateFungibleSend(this.#preparation, options);
  }

  /** Fund one private P2ID with exactly the selected piece from the current sender vault. */
  preparePrivateNonFungibleSend(options: PrivateNonFungibleSendOptions<Mode>): Promise<PrivateNonFungibleSendReview> {
    return payments.preparePrivateNonFungibleSend(this.#preparation, options);
  }

  /** Reopen a signed payment using the original note backup and its approval-only handle. */
  restoreSignedPrivateFungibleSend(options: RestoreSignedPrivateFungibleSendOptions<Mode>): Promise<PrivateFungibleSendReview> {
    return payments.restoreSignedPrivateFungibleSend(this.#preparation, options);
  }

  /** Reopen the original signed payment of an indivisible piece on a fresh device. */
  restoreSignedPrivateNonFungibleSend(options: RestoreSignedPrivateNonFungibleSendOptions<Mode>): Promise<PrivateNonFungibleSendReview> {
    return payments.restoreSignedPrivateNonFungibleSend(this.#preparation, options);
  }

  /** Fund a new standard private SWAP. Identical prices can describe different offers. */
  prepareSwapOffer(options: SwapOfferOptions<Mode>): Promise<SwapOfferReview> {
    return swaps.prepareSwapOffer(this.#preparation, options);
  }

  /** Review the exact creation approval already held by Guardian, before any candidate or submission. */
  restoreSwapOffer(options: RestoreSwapOfferOptions<Mode>): Promise<SwapOfferReview> {
    return swaps.restoreSwapOffer(this.#preparation, options);
  }

  /** Fill a standard private two-fungible SWAP. The caller reviews both sides before authorizing. */
  prepareSwapFill(options: SwapFillOptions<Mode>): Promise<SwapFillReview> {
    return swaps.prepareSwapFill(this.#preparation, options);
  }

  cancelReview(reviewId: string): void {
    this.#approvals.cancel(reviewId);
  }

  /** A host may require its saved order to match the handle before signing, publishing or broadcasting. */
  async authorize(reviewId: string, operation: AbortSignal = this.signal, progress: Progress = this.progress,
    verifyCheckpoint?: OperationUpdate): Promise<void> {
    operation.throwIfAborted();
    return this.#exclusive(() => this.#approvals.authorize(reviewId, operation, progress, verifyCheckpoint));
  }

  /** Reconcile an inconclusive publication using only the signature retained for this open review. */
  async resumeSignedApproval(reviewId: string, operation: AbortSignal = this.signal, progress: Progress = this.progress,
    verifyCheckpoint?: OperationUpdate): Promise<void> {
    operation.throwIfAborted();
    return this.#exclusive(() => this.#approvals.resume(reviewId, operation, progress, verifyCheckpoint));
  }

  async retryProof(signal: AbortSignal = this.signal, progress: Progress = this.progress): Promise<void> {
    const active = AbortSignal.any([this.signal, signal]);
    const check = () => this.#active(active);
    active.throwIfAborted();
    return this.#exclusive(async () => {
      check();
      await this.authority.readOnly(() => guardGuardianRead(this.multisigs.guardianClient, check, () => this.#accountState.sync({ signal: active })));
      await this.#transactions.retryProof(active, progress);
    });
  }

  /** Resend this session's original proof once after an inconclusive submission. The snapshot supplies its ID and expiry. */
  async retrySubmission(expectedTxId: string, signal: AbortSignal = this.signal, progress: Progress = this.progress): Promise<void> {
    const active = AbortSignal.any([this.signal, signal]);
    active.throwIfAborted();
    return this.#exclusive(() => this.#transactions.retrySubmission(expectedTxId, active, progress, window =>
      this.authority.readOnly(() => this.#accountState.sync({ forResubmission: window === 'full', signal: active }))));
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
      this.#approvals.assertCanPrepare();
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

  #readOperation(saved: OperationHandle): OperationHandle {
    return readOperationHandle(saved, this.id, this.#accountState.guardianCommitment);
  }
}
