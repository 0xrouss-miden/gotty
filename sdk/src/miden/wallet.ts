import type { Reconnection } from '../evm/reconnect.ts';
import { createSessionStore } from '#session-store';
import { Endpoint, type MidenClient, RpcClient } from '@miden-sdk/miden-sdk';
import { GuardianHttpError, type HistoryOptions, type HistoryPage, type Signer } from '@openzeppelin/guardian-client';
import { MultisigClient, type Multisig } from '@openzeppelin/miden-multisig-client';
import { sessionSignal, whileActive } from '../lifetime.ts';
import { notify } from '../notifications.ts';
import { preparationClient } from './account/preparation-client.ts';
import { AccountObserver, type ForegroundOptions } from './account/observer.ts';
import { verifyGuardian, verifyRpc, verifyServices } from './account/verify.ts';
import { createClient, releaseStore, type SessionStore } from './account/services.ts';
import { openAccount } from './account/open.ts';
import { AccountState } from './account/state.ts';
import type { AccountSelection, AccountSnapshot, NoteFaucets, Progress, WatchAccountOptions } from './account/types.ts';
import { assetId, networkAddress } from './address.ts';
import type {
  CandidateAbandonmentCheckpoint, CandidateAbandonmentOptions, CandidateAbandonmentRequest, CandidateAbandonmentStatus,
  ExpiredCandidateInspection, ExpiredCandidateReview,
} from './candidate-recovery/index.ts';
import { CandidateRecovery } from './candidate-recovery/recovery.ts';
import { AccountConflictError, PilotError } from './errors.ts';
import { captureRecovery } from './guardian-switch/input.ts';
import type { GuardianSwitchOptions, GuardianSwitchRecovery, GuardianSwitchSubmission } from './guardian-switch/types.ts';
import { createAccountAuthority } from './guardian/authority.ts';
import { guardGuardianRead, secureGuardian } from './guardian/client-compat.ts';
import { snapshotNetwork, type MidenNetwork, type NetworkProfile } from './network.ts';
import { registerPrivateInbox } from './notes/inbox.ts';
import { importPrivateP2id, listPrivatePayments } from './notes/private.ts';
import type {
  ConfirmPrivateDisclosure, PrivateClaimOptions, PrivateClaimReview, PrivateFungibleClaimOptions, PrivateFungibleClaimReview,
  PrivateFungibleNoteFile, PrivateNonFungibleClaimOptions, PrivateNonFungibleClaimReview, PrivateNonFungibleNoteFile,
  PrivateNoteImport,
} from './notes/types.ts';
import { OperationRecovery } from './operation-recovery/lookup.ts';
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
import { ReviewApproval, type ReviewPolicy } from './proposals/approval.ts';
import { bindOption, type Preparation } from './proposals/preparation.ts';
import {
  assertLocalProvingAvailable, proverDisclosure, readProvingMode, type ProvingMode, type ProvingServices,
} from './proving/policy.ts';
import { importSwapReturn } from './swaps/return.ts';
import type {
  RestoreSwapOfferOptions, SwapFillOptions, SwapFillReview, SwapOfferOptions, SwapOfferReview, SwapReturnImport,
  SwapReturnOptions,
} from './swaps/types.ts';
import { TransactionLifecycle } from './transactions/lifecycle.ts';
import * as payments from './payments/index.ts';
import * as swaps from './swaps/prepare.ts';

export type MidenPilotConfig = MidenNetwork;

type OpenPreferences = AccountSelection & { recoverGuardianSwitch?: GuardianSwitchRecovery; signal?: AbortSignal; onClose?: () => void; onOperationUpdate?: OperationUpdate; noteFaucets?: NoteFaucets };
type SessionConfig<Mode extends ProvingMode> = NetworkProfile & ProvingServices<Mode> & { readonly proving: Mode };

/** A single authenticated, disposable account client. The caller owns the session lifetime. */
export class MidenPilotWallet<Mode extends ProvingMode = 'remote'> {
  readonly #config: SessionConfig<Mode>;
  readonly id: string;
  readonly address: string;
  readonly tokenId: string;
  readonly #approvals: ReviewApproval;
  readonly #preparation: Preparation<Mode>;
  readonly #candidateRecovery: CandidateRecovery;
  readonly #operations: OperationRecovery;
  readonly #transactions: TransactionLifecycle;
  readonly #observer: AccountObserver<AccountSnapshot>;
  #closing?: Promise<void>;
  readonly #accountState: AccountState;
  readonly #rpc: RpcClient;
  readonly #verifyNetwork: (signal: AbortSignal) => Promise<string>;

  private constructor(
    private readonly miden: ReturnType<typeof preparationClient>,
    private readonly multisigs: MultisigClient,
    private readonly account: Multisig,
    config: SessionConfig<Mode>,
    private readonly store: SessionStore,
    private readonly authority: ReturnType<typeof createAccountAuthority>,
    readonly recovered: boolean,
    private readonly progress: Progress,
    private readonly onClose?: () => void,
    private readonly forgetSelection?: () => void,
    onOperationUpdate?: OperationUpdate,
    noteFaucets?: 'all' | ReadonlySet<string>,
  ) {
    const { client } = miden;
    this.#config = config;
    this.id = account.accountId;
    this.address = networkAddress(this.id, config.network);
    this.tokenId = assetId(config.tokenId, config.network);
    this.#rpc = new RpcClient(new Endpoint(config.rpcUrl));
    const guardian = multisigs.guardianClient, rpc = this.#rpc;
    const check = (signal?: AbortSignal) => this.#active(signal);
    const verifyNetwork = (signal: AbortSignal) =>
      verifyServices(client, guardian, config, authority.signer.scheme, () => check(signal));
    this.#verifyNetwork = verifyNetwork;
    this.#transactions = new TransactionLifecycle({ client, guardian, rpc, prover: config.prover, check, verifyNetwork, onOperationUpdate });
    this.#accountState = new AccountState({
      account, authority, client, guardian, rpc, transactions: this.#transactions,
      network: config.network, address: this.address, tokenId: this.tokenId, noteFaucets,
    });
    this.#approvals = new ReviewApproval({
      notes: client.notes, account, authority, guardian, rpc, check, verifyNetwork, exclusive: action => this.#exclusive(action),
      transactions: this.#transactions, sync: signal => this.#accountState.sync({ signal }),
    });
    this.#observer = new AccountObserver(authority, async () => {
      if (config.network === 'mainnet' || this.#transactions.pending) await verifyNetwork(this.signal);
      return this.#accountState.snapshot();
    });
    this.#preparation = {
      id: this.id, tokenId: this.tokenId, client, account, guardian, rpc, config: Object.freeze({ ...config, verifyNetwork }), authority, check,
      accountState: this.#accountState, approvals: this.#approvals, transactions: this.#transactions,
      prepareNote: (signal, prepare, policy, scoped) => this.#prepareNote(signal, prepare, policy, scoped),
      prepareReview: prepare => this.#prepareReview(prepare),
    };
    // Do not settle a saved operation, disclose a note or reconcile a candidate against a changed deployment.
    const read = <T>(action: () => Promise<T>, signal?: AbortSignal) => this.#observer.read(async () => {
      await verifyNetwork(sessionSignal(this.signal, signal));
      return action();
    }, signal);
    registerPrivateInbox(this, signal => read(() => listPrivatePayments(client, account.accountId, signal, config.network), signal));
    this.#operations = new OperationRecovery({
      network: config.network, accountId: this.id, guardianCommitment: this.#accountState.guardianCommitment, tokenId: this.tokenId,
      signal: this.signal, guardian, rpc, notes: client.notes, transactions: this.#transactions, read, check,
    });
    this.#candidateRecovery = new CandidateRecovery({
      network: config.network, accountId: this.id, accountState: this.#accountState, authority, guardian, guardianUrl: config.guardianUrl,
      rpc, read, check, verifyNetwork, exclusive: (action, options) => this.#exclusive(action, options),
    });
  }

  get network() { return this.#config.network; }
  get genesisCommitment() { return this.#config.genesisCommitment; }
  get tokenDecimals() { return this.#config.tokenDecimals; }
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
    preferences: OpenPreferences & { proving?: ProvingMode; reconnect?: Reconnection } = {},
  ) {
    if (!preferences || typeof preferences !== 'object' || Array.isArray(preferences)) throw new PilotError('Supply the Miden session options.');
    const { proving, signal: hostSignal, accountId: selectedId, selectAccount, onClose, onOperationUpdate, noteFaucets: issuers } = preferences;
    const recoverGuardianSwitch = captureRecovery(preferences.recoverGuardianSwitch);
    const mode = readProvingMode(proving);
    if (mode === 'local') assertLocalProvingAvailable();
    const endpoints = snapshotNetwork(network);
    const config = Object.freeze({ ...endpoints, proving: mode, prover: proverDisclosure(mode, endpoints.proverUrl) });
    const selection = { accountId: selectedId, selectAccount: selectAccount?.bind(preferences) };
    const noteFaucets = issuers === undefined || issuers === 'all' ? issuers : new Set(issuers.map(id => assetId(id, config.network)));
    const authority = createAccountAuthority(source, assertHost, hostSignal);
    const { signal, assertActive: assertSession } = authority;
    assertSession();
    let store: SessionStore | undefined;
    let client: MidenClient | undefined;
    let multisigs: MultisigClient | undefined;
    try {
      store = await createSessionStore(() => authority.close(
        new PilotError('Your Miden session ended when the browser suspended this page. Reconnect to Miden with your selected wallet.')));
      assertSession();
      client = await createClient(config, store, mode);
      assertSession();
      const miden = preparationClient(client);
      multisigs = new MultisigClient(miden.client, {
        guardianEndpoint: config.guardianUrl,
        midenRpcEndpoint: config.rpcUrl,
        prover: mode === 'local' ? undefined : { url: config.proverUrl },
        executionMode: 'self_executed',
      });
      const guardian = multisigs.guardianClient;
      secureGuardian(guardian, signal, () => verifyServices(miden.client, guardian, config, authority.signer.scheme, assertSession));
      const { reconnect } = preferences;
      const { account, recovered, remembered } = await openAccount(client, multisigs, authority, config, selection, progress, reconnect, recoverGuardianSwitch);
      const wallet = new MidenPilotWallet(miden, multisigs, account, config, store, authority, recovered, progress,
        onClose?.bind(preferences), reconnect?.forget.bind(reconnect), onOperationUpdate?.bind(preferences), noteFaucets);
      if (wallet.recovered) await wallet.#accountState.recoverPublicNotes(remembered?.notes,
        notes => { if (remembered) reconnect?.remember({ ...remembered, notes }); });
      assertSession();
      signal.addEventListener('abort', wallet.#onAbort, { once: true });
      return wallet;
    } catch (error) {
      const failure = signal.aborted ? signal.reason : error;
      authority.close();
      void multisigs?.endSession().catch(() => false);
      await releaseStore(client, store).catch(cleanup => {
        throw new AggregateError([failure, cleanup], 'The Miden session could not open or finish cleanup.', { cause: failure });
      });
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
      try { await releaseStore(this.miden.client, this.store); }
      finally { this.#rpc.free?.(); }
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

  /** Rotate only this deployed account. Once dispatched, reconnect using recoverGuardianSwitch and the saved backup. */
  async switchGuardian(options: GuardianSwitchOptions<Mode>): Promise<GuardianSwitchSubmission> {
    const { signal: caller, target, saveCheckpoint, confirmSwitch } = options;
    const signal = sessionSignal(this.signal, caller);
    this.#active(signal);
    if (!target || typeof saveCheckpoint !== 'function' || typeof confirmSwitch !== 'function') {
      throw new PilotError('Supply a Guardian, explicit consent and protected backup storage.');
    }
    const selected = { guardianUrl: target.guardianUrl, guardianCommitment: target.guardianCommitment };
    const request = { target: selected, confirmSwitch: confirmSwitch.bind(options), saveCheckpoint: saveCheckpoint.bind(options) };
    let closing: Promise<void | true> | undefined;
    const retire = () => {
      if (closing) return;
      if (this.forgetSelection) notify(this.forgetSelection);
      // A store failure cannot undo dispatch. Observe it immediately, then report it alongside the outcome.
      closing = this.close().catch(() => true as const);
    };
    const outcome = await this.#exclusive(async () => {
      this.#active(signal);
      this.#approvals.assertCanPrepare('exclusive');
      if (this.#transactions.pending) throw new AccountConflictError('account_busy');
      const { switchGuardian } = await import('./guardian-switch/switch.ts');
      return switchGuardian<Mode>({ accountId: this.id, feeFaucetId: this.tokenId, state: this.#accountState,
        config: this.#config, client: this.miden.client, guardian: this.multisigs.guardianClient,
        rpc: this.#rpc, authority: this.authority, signal, retire }, request);
    }, { preserveOutcomeOnClose: true, drainOnAbort: signal });
    return await closing ? { ...outcome, cleanupFailed: true } : outcome;
  }

  /** Read the canonical fungible vault for this account, without discovering notes or reconciling proposals. */
  async getFungibleBalances({ signal: caller }: { signal?: AbortSignal } = {}): Promise<{ faucetId: string; amount: string }[]> {
    const signal = sessionSignal(this.signal, caller);
    const check = () => this.#active(signal);
    return this.#observer.read(async () => {
      check();
      if (this.#transactions.pending || this.#approvals.signed) throw new AccountConflictError('account_busy');
      const guardian = this.multisigs.guardianClient;
      await this.#verifyNetwork(signal);
      return guardGuardianRead(guardian, check, () => this.#accountState.fungibleBalances(check));
    }, caller);
  }

  /** Read canonical Guardian history, newest first. Resume with the page's opaque nextCursor. */
  getHistory({ limit, cursor }: HistoryOptions = {}): Promise<HistoryPage> {
    return this.#observer.read(async () => {
      if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 500)) {
        throw new RangeError('History page size must be an integer between 1 and 500.');
      }
      if (cursor !== undefined && typeof cursor !== 'string') throw new TypeError('Expected a Guardian history cursor.');
      await verifyGuardian(this.multisigs.guardianClient, this.#config, this.authority.signer.scheme, () => this.#active());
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
  getOperationStatus(saved: OperationHandle): Promise<OperationStatus> {
    return this.#operations.status(saved);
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
  getPublicPaymentOutput(options: PublicPaymentOutputOptions): Promise<PublicPaymentOutput | null> {
    return this.#operations.publicOutput(options);
  }

  /** Verify that the selected payer funded this exact backup, including after a device change. */
  getPrivateSendReceipt(options: PrivateSendReceiptOptions): Promise<PrivateSendReceipt | null> {
    return this.#operations.privateReceipt(options);
  }

  /** Rebuild the file of a private payment from Guardian's record. Returns null until Guardian confirms that payment. */
  getPrivateNoteFile(options: { nonce: number; noteId: string; signal?: AbortSignal }):
    Promise<PrivateFungibleNoteFile | PrivateNonFungibleNoteFile | null> {
    return this.#operations.privateNoteFile(options);
  }

  /** Send the note of a confirmed private payment to its recipient through Note Transport, which stores it unencrypted.
   * Returns false until Guardian and Miden confirm that payment. After an error, call it again with the same values.
   */
  deliverPrivateNote(options: { nonce: number; noteId: string; signal?: AbortSignal }): Promise<boolean> {
    return this.#operations.deliverPrivateNote(options);
  }

  /** Check whether the recipient claimed a private payment. A claim is final. False means that no claim was found yet,
   * or that the payment is not confirmed. Miden RPC receives a prefix of the note's nullifier.
   */
  isPrivateNoteClaimed(options: { nonce: number; noteId: string; signal?: AbortSignal }): Promise<boolean> {
    return this.#operations.isPrivateNoteClaimed(options);
  }

  /** Check that the selected offer was funded by this exact canonical creation. Guardian receives only the account and nonce. */
  verifySwapOfferCreation(saved: OperationHandle, noteId: string): Promise<boolean> {
    return this.#operations.verifySwapCreation(saved, noteId);
  }

  prepareSend(input: SendOptions<Mode>): Promise<Review>;
  prepareSend(recipient: string, amount: string): Promise<Review>;
  prepareSend(value: string | SendOptions<Mode>, amount?: string): Promise<Review> {
    return payments.prepareSend(this.#preparation, value, amount);
  }

  importPrivateNote(bytes: Uint8Array, expectedNoteId: string, { faucetId: requested }: { faucetId?: string } = {}): Promise<PrivateNoteImport> {
    const copy = Uint8Array.from(bytes);
    return this.#exclusive(async () => {
      const faucetId = requested === undefined ? this.tokenId : assetId(requested, this.network);
      await verifyRpc(this.miden.client, this.#config, () => this.#active());
      return importPrivateP2id(this.miden.client, this.#rpc, this.id, faucetId, copy, expectedNoteId, this.signal);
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
  async importSwapReturn(input: SwapReturnOptions): Promise<SwapReturnImport> {
    const { network, genesisCommitment, noteId, offerFile, returnFile, confirmDisclosure, signal: caller } = input;
    const signal = sessionSignal(this.signal, caller);
    this.#active(signal);
    const options = {
      network, genesisCommitment, noteId, offerFile: Uint8Array.from(offerFile), returnFile: Uint8Array.from(returnFile),
      confirmDisclosure: bindOption(input, confirmDisclosure),
    };
    return whileActive(signal, () => this.#exclusive(() => this.authority.readOnly(() =>
      importSwapReturn(this.miden.client, this.#rpc, this.#config, this.id, options, signal,
        () => verifyRpc(this.miden.client, this.#config, () => this.#active(signal)))), { drainOnAbort: signal }));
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
    return this.#approvals.authorize(reviewId, operation, progress, verifyCheckpoint);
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
      await this.#verifyNetwork(active);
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
  #prepareNote<T>(signal: AbortSignal, prepare: () => Promise<T>, policy: ReviewPolicy = 'exclusive', scoped = true): Promise<T> {
    const check = () => this.#active(signal);
    return whileActive(signal, () => this.#prepareReview(() => scoped
      ? this.authority.readOnly(() => this.miden.guard(check, () => guardGuardianRead(this.multisigs.guardianClient, check, prepare)))
      : prepare(), signal, policy));
  }

  #prepareReview<T>(prepare: () => Promise<T>, drainOnAbort?: AbortSignal, policy: ReviewPolicy = 'replace-unsigned'): Promise<T> {
    return this.#exclusive(async () => {
      this.#approvals.assertCanPrepare(policy);
      if (this.network === 'mainnet') await this.#verifyNetwork(sessionSignal(this.signal, drainOnAbort));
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
}
