import {
  AccountId, Address, Endpoint, MidenClient, NetworkId, NoteScript, NoteType, RpcClient,
  TransactionProver, TransactionSummary, type TransactionExecution,
} from '@miden-sdk/miden-sdk';
import { GuardianHttpError, SESSION_REQUEST_VERSION, type HistoryEntry, type Signer } from '@openzeppelin/guardian-client';
import { MultisigClient, summaryApprovalExpirationBlockNum, type Multisig, type Proposal } from '@openzeppelin/miden-multisig-client';
import { parseAmount } from './amount.ts';
import { PilotError } from './errors.ts';

export interface MidenPilotConfig {
  guardianUrl: string;
  rpcUrl: string;
  proverUrl: string;
  tokenId: string;
  noteTransportUrl?: string;
}

export type NoteToClaim = { id: string; sender: string; amount: bigint };
type Intent = { kind: 'send'; recipient: string; amount: bigint } | { kind: 'claim'; note: NoteToClaim };
export type Review = Readonly<{ id: string; amount: bigint; fee: bigint; expiresAt: number | undefined } & (
  { kind: 'send'; recipient: string } | { kind: 'claim'; noteId: string }
)>;

type Attempt = {
  nonce: number;
  proposalId: string;
  scanFrom: number;
  approvalExpiresAt?: number;
  execution?: TransactionExecution;
  canRetryProof: boolean;
  txId?: string;
  expiration?: number;
};

export type Receipt = { proposalId: string; txId?: string; block?: number };
export type Snapshot = {
  balance: bigint;
  notes: NoteToClaim[];
  history: HistoryEntry[];
  pending: boolean;
  retryProof: boolean;
  receipt?: Receipt;
  expired: boolean;
  recoveryIncomplete: boolean;
};

type Progress = (stage: 'guardian' | 'recovery' | 'signing' | 'proving' | 'submitting' | 'confirming') => void;

function summaryFrom(data: string): TransactionSummary {
  return TransactionSummary.deserialize(Uint8Array.from(atob(data), char => char.charCodeAt(0)));
}

function accountId(input: string): string {
  try {
    if (/^0x[0-9a-f]{30}$/i.test(input)) return AccountId.fromHex(input.toLowerCase()).toString();
    if (!input.toLowerCase().startsWith('mtst1')) throw new Error('Expected testnet address');
    return Address.fromBech32(input).accountId().toString();
  } catch {
    throw new PilotError('Enter a valid Miden Testnet address.');
  }
}

function testnetAddress(id: string): string {
  return Address.fromAccountId(AccountId.fromHex(id)).toBech32(NetworkId.testnet());
}

function matches(proposal: Proposal, intent: Intent, tokenId: string): boolean {
  const meta = proposal.metadata;
  if (intent.kind === 'claim') {
    return meta.proposalType === 'consume_notes' && meta.noteIds.length === 1 && meta.noteIds[0] === intent.note.id;
  }
  return meta.proposalType === 'p2id' && meta.recipientId === intent.recipient && meta.faucetId === tokenId &&
    meta.amount === intent.amount.toString() && (meta.noteType ?? 'public') === 'public' &&
    meta.reclaimHeight === undefined && meta.timelockHeight === undefined;
}

async function releaseStore(client: MidenClient, name: string | undefined): Promise<void> {
  await client[Symbol.asyncDispose]();
  if (!name || typeof indexedDB === 'undefined') return;
  await new Promise<void>((resolve, reject) => {
    const deletion = indexedDB.deleteDatabase(name);
    deletion.onsuccess = () => resolve();
    deletion.onerror = () => reject(deletion.error);
  });
}

/** A single authenticated, disposable account client. The caller owns the session lifetime. */
export class MidenPilotWallet {
  readonly id: string;
  readonly address: string;
  readonly tokenId: string;
  #review?: { proposal: Proposal; review: Review; intent: Intent };
  #attempt?: Attempt;
  #receipt?: Receipt;
  #expired = false;
  #task?: Promise<unknown>;
  #closed = false;
  #recoveryIncomplete = false;
  readonly #rpc: RpcClient;

  private constructor(
    private readonly client: MidenClient,
    private readonly multisigs: MultisigClient,
    private readonly account: Multisig,
    private readonly config: MidenPilotConfig,
    private readonly store: string,
    private readonly assertSession: () => void,
    readonly recovered: boolean,
  ) {
    this.id = account.accountId;
    this.address = testnetAddress(this.id);
    this.tokenId = accountId(config.tokenId);
    this.#rpc = new RpcClient(new Endpoint(config.rpcUrl));
  }

  static async open(config: MidenPilotConfig, signer: Signer, assertSession: () => void, progress: Progress) {
    assertSession();
    const client = await MidenClient.create({
      rpcUrl: config.rpcUrl,
      proverUrl: config.proverUrl,
      feeFaucetId: config.tokenId,
      noteTransportUrl: config.noteTransportUrl ?? 'https://transport.testnet.miden.io',
      storeName: `gotty-${crypto.randomUUID()}`,
      useWorker: false,
      autoSync: false,
    });
    let store: string | undefined;
    let multisigs: MultisigClient | undefined;
    try {
      store = await client.storeIdentifier();
      multisigs = new MultisigClient(client, {
        guardianEndpoint: config.guardianUrl,
        midenRpcEndpoint: config.rpcUrl,
        prover: { url: config.proverUrl },
        executionMode: 'self_executed',
      });
      progress('guardian');
      const guardian = multisigs.guardianClient;
      const [status] = await Promise.all([guardian.getStatus(), client.syncChain()]);
      if (status.status !== 'ok') {
        throw new PilotError('Guardian is unavailable. Try again.');
      }
      if (status.environment !== 'testnet') {
        throw new PilotError('The configured Guardian must use Miden Testnet.');
      }
      const version = typeof status.version === 'string' ? status.version : 'unknown';
      if (!/^0\.20\.(?:0|[1-9]\d*)$/.test(version)) {
        throw new PilotError(`This wallet requires a stable Guardian 0.20.x release. The endpoint reports ${version}.`);
      }
      if (status.sessions?.requestAuthVersion !== SESSION_REQUEST_VERSION) {
        throw new PilotError(`The Guardian endpoint must support v${SESSION_REQUEST_VERSION} sessions.`);
      }
      if ((await client.feeFaucetId()).toString() !== accountId(config.tokenId)) {
        throw new PilotError('The configured token differs from the testnet fee asset.');
      }
      guardian.setSigner(signer);
      const lookup = () => guardian.lookupAccountByKeyCommitment(signer.commitment);
      const { accounts: found } = await lookup();
      found.sort((a, b) => a.accountId.localeCompare(b.accountId));
      assertSession();

      let account: Multisig;
      let recovered = found.length > 0;
      if (found.length) {
        progress('recovery');
        await multisigs.startSession(signer, { ttlSeconds: 3600 });
        account = await multisigs.load(found[0].accountId, signer);
      } else {
        const { commitment } = await guardian.getPubkey(signer.scheme);
        // The seed builds a reproducible account ID. Authorization still requires the private signer.
        const identity = new TextEncoder().encode(`gotty:testnet:v1:${signer.commitment}:${commitment}`);
        const seed = new Uint8Array(await crypto.subtle.digest('SHA-256', identity));
        assertSession();
        account = await multisigs.create({
          threshold: 1,
          signerCommitments: [signer.commitment],
          guardianCommitment: commitment,
          signatureScheme: signer.scheme,
          storageMode: 'private',
          seed,
        }, signer);
        assertSession();
        try {
          await account.registerOnGuardian();
        } catch (error) {
          assertSession();
          const { accounts } = await lookup();
          if (!accounts.some(match => match.accountId === account.accountId)) throw error;
          recovered = true;
        }
        assertSession();
        await multisigs.startSession(signer, { ttlSeconds: 3600 });
        if (recovered) account = await multisigs.load(account.accountId, signer);
      }

      if (account.threshold !== 1 || account.signerCommitments.length !== 1 ||
        account.signerCommitments[0].toLowerCase() !== signer.commitment.toLowerCase()) {
        throw new PilotError('The selected account requires a different signing policy.');
      }
      const wallet = new MidenPilotWallet(client, multisigs, account, config, store, assertSession, recovered);
      if (wallet.recovered) await wallet.#recoverPublicNotes();
      assertSession();
      return wallet;
    } catch (error) {
      await releaseStore(client, store);
      void multisigs?.endSession().catch(() => false);
      throw error;
    }
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#review = undefined;
    this.#attempt = undefined;
    this.#receipt = undefined;
    await this.#task?.catch(() => undefined);
    // An expired or unreachable server cannot keep a usable browser session key.
    void this.multisigs.endSession().catch(() => false);
    await releaseStore(this.client, this.store);
  }

  refresh(): Promise<Snapshot> {
    return this.#exclusive(async () => {
      if (this.#recoveryIncomplete) await this.#recoverPublicNotes();
      const { pending } = await this.#sync({ fetchPrivateNotes: true });
      const [notes, history, balance] = await Promise.all([
        this.#notes(),
        this.account.deltaHistory({ limit: 12 }),
        this.#balance(),
      ]);
      return {
        notes, history: history.entries, balance, pending, receipt: this.#receipt, expired: this.#expired,
        retryProof: this.#attempt?.canRetryProof ?? false, recoveryIncomplete: this.#recoveryIncomplete,
      };
    });
  }

  prepareSend(recipient: string, amount: string): Promise<Review> {
    return this.#exclusive(async () => {
      const recipientId = accountId(recipient.trim());
      if (recipientId === this.id) throw new PilotError('Enter a different Miden account address.');
      let units: bigint;
      try { units = parseAmount(amount); } catch (error) {
        throw new PilotError((error as Error).message);
      }
      return this.#prepare({ kind: 'send', recipient: recipientId, amount: units });
    });
  }

  prepareClaim(noteId: string): Promise<Review> {
    return this.#exclusive(async () => {
      await this.client.syncChain();
      const note = (await this.#notes()).find(item => item.id === noteId);
      if (!note) throw new PilotError('This note is no longer available. Refresh your balance.');
      return this.#prepare({ kind: 'claim', note });
    });
  }

  cancelReview(reviewId: string): void {
    if (this.#review?.review.id === reviewId) this.#review = undefined;
  }

  authorize(reviewId: string, signal: AbortSignal, progress: Progress): Promise<void> {
    return this.#exclusive(async () => {
      const current = this.#review;
      if (!current || current.review.id !== reviewId) throw new PilotError('Review the transaction again.');
      const { proposal, review, intent } = current;
      const check = () => { this.#active(); signal.throwIfAborted(); };
      check();
      const { pending, nonce } = await this.#sync();
      if (pending || nonce + 1 !== proposal.nonce) throw new PilotError('The account state changed. Refresh and review the transaction again.');
      const height = await this.client.getSyncHeight();
      if (review.expiresAt !== undefined && height >= review.expiresAt) {
        this.#review = undefined;
        throw new PilotError('The review expired. Prepare the transaction again.');
      }
      check();
      progress('signing');
      let approved: Proposal | undefined;
      try {
        approved = await this.account.signProposal(proposal.id);
      } catch (error) {
        if (!(error instanceof GuardianHttpError) || error.code !== 'proposal_already_signed') throw error;
        // On a lost response, reload the stored approval for this exact proposal.
        check();
        approved = (await this.account.syncProposals()).find(item => item.id === proposal.id && item.signatures.length > 0);
      }
      if (!approved || approved.id !== reviewId || approved.txSummary !== proposal.txSummary || !matches(approved, intent, this.tokenId)) {
        throw new PilotError('The signed transaction differs from the one you reviewed.');
      }
      check();
      progress('proving');
      this.#review = undefined;
      const attempt: Attempt = {
        nonce: proposal.nonce, proposalId: proposal.id, scanFrom: height,
        canRetryProof: false, approvalExpiresAt: review.expiresAt,
      };
      this.#attempt = attempt;
      this.#receipt = undefined;
      this.#expired = false;
      const request = await this.account.createTransactionProposalRequest(proposal.id);
      check();
      attempt.execution = await this.client.transactions.executeRequest(this.id, request);
      await this.#proveAndSubmit(attempt, check, progress);
    });
  }

  retryProof(signal: AbortSignal, progress: Progress): Promise<void> {
    return this.#exclusive(async () => {
      await this.#sync();
      const attempt = this.#attempt;
      if (!attempt?.canRetryProof) throw new PilotError('This proof is no longer eligible for retry. Refresh the transaction status.');
      progress('proving');
      await this.#proveAndSubmit(attempt, () => { this.#active(); signal.throwIfAborted(); }, progress);
    });
  }

  async #proveAndSubmit(attempt: Attempt, check: () => void, progress: Progress): Promise<void> {
    const execution = attempt.execution;
    if (!execution) throw new Error('Execute the transaction locally before proving it.');
    check();
    const proof = await execution.prove({ prover: TransactionProver.newRemoteProver(this.config.proverUrl, 35_000n) });
    check();
    const expiration = proof.proof.expirationBlockNumber();
    if (await this.client.getSyncHeight() >= expiration) throw new PilotError('The proof expired before submission.');
    check();
    attempt.expiration = expiration;
    attempt.txId = execution.id.toHex();
    attempt.execution = undefined;
    attempt.canRetryProof = false;
    progress('submitting');
    const submission = await proof.submit();
    await submission.apply();
    this.#active();
    progress('confirming');
  }

  #active(): void {
    if (this.#closed) throw new DOMException('Session closed', 'AbortError');
    this.assertSession();
  }

  async #exclusive<T>(operation: () => Promise<T>): Promise<T> {
    this.#active();
    if (this.#task) throw new PilotError('A transaction is already in progress.');
    const task = operation();
    this.#task = task;
    try {
      const result = await task;
      this.#active();
      return result;
    } finally {
      this.#task = undefined;
    }
  }

  async #recoverPublicNotes(): Promise<void> {
    const report = await this.account.recoverNotes({ transportDrain: false, proposalImport: false });
    this.#recoveryIncomplete = report.problems.length > 0 || Boolean(report.backfill?.retryable);
  }

  async #balance(): Promise<bigint> {
    const account = await this.client.accounts.get(this.id);
    if (!account) throw new PilotError('Account unavailable. Try again in a moment.');
    return account.vault().getBalance(AccountId.fromHex(this.tokenId));
  }

  async #notes(): Promise<NoteToClaim[]> {
    const records = await this.client.notes.listAvailable({ account: this.id });
    const p2id = NoteScript.p2id().root().toHex();
    const p2ide = NoteScript.p2ide().root().toHex();
    const account = AccountId.fromHex(this.id);
    const targetSuffix = account.suffix().asInt();
    const targetPrefix = account.prefix().asInt();
    return records.flatMap(record => {
      const id = record.id()?.toString();
      const metadata = record.metadata();
      if (!id || !metadata) return [];
      const details = record.details();
      const recipient = details.recipient();
      const root = recipient.script().root().toHex();
      if (root !== p2id && root !== p2ide) return [];
      // P2IDE stores the reclaimer's account before the payment target.
      const targetIndex = root === p2ide ? 2 : 0;
      const storage = recipient.storage().items();
      if (storage[targetIndex]?.asInt() !== targetSuffix || storage[targetIndex + 1]?.asInt() !== targetPrefix) return [];
      const assets = details.assets();
      const [asset, extra] = assets.fungibleAssets();
      if (!asset || extra || assets.nonFungibleAssets().length || asset.faucetId().toString() !== this.tokenId) return [];
      return [{ id, sender: metadata.sender().toString(), amount: asset.amount() }];
    });
  }

  async #prepare(intent: Intent): Promise<Review> {
    const { pending, nonce } = await this.#sync();
    if (pending) throw new PilotError('Refresh the pending transaction status before continuing.');
    const amount = intent.kind === 'send' ? intent.amount : intent.note.amount;
    if (intent.kind === 'send' && amount > await this.#balance()) throw new PilotError('Insufficient balance.');
    const height = await this.client.getSyncHeight();
    // Reuse an identical proposal if the previous response was lost. Expired reviews require a fresh summary.
    const existing = (await this.account.syncProposals()).find(proposal => {
      if (proposal.nonce !== nonce + 1 || proposal.verification.status !== 'verified' || !matches(proposal, intent, this.tokenId)) return false;
      return (summaryApprovalExpirationBlockNum(summaryFrom(proposal.txSummary)) ?? Infinity) > height + 2;
    });
    this.#active();
    const proposal = existing ?? (intent.kind === 'send'
      ? await this.account.createP2idProposal(intent.recipient, this.tokenId, amount, { noteType: NoteType.Public, approvalExpirationDelta: 32 })
      : await this.account.createConsumeNotesProposal([intent.note.id], { approvalExpirationDelta: 32 }));
    const summary = summaryFrom(proposal.txSummary);
    if (proposal.nonce !== nonce + 1 || proposal.accountId !== this.id ||
      summary.toCommitment().toHex() !== proposal.id || !matches(proposal, intent, this.tokenId)) {
      throw new PilotError('Guardian returned a different proposal for this transaction.');
    }
    const vault = summary.accountDelta().vault();
    const nativeTotal = (assets: ReturnType<typeof vault.addedFungibleAssets>) => assets
      .filter(asset => asset.faucetId().toString() === this.tokenId)
      .reduce((total, asset) => total + asset.amount(), 0n);
    const change = nativeTotal(vault.addedFungibleAssets()) - nativeTotal(vault.removedFungibleAssets());
    const fee = (intent.kind === 'send' ? -amount : amount) - change;
    if (fee < 0n) throw new PilotError('The proposed balance change differs from the transaction amount.');
    const details = intent.kind === 'send'
      ? { kind: 'send' as const, recipient: testnetAddress(intent.recipient) }
      : { kind: 'claim' as const, noteId: intent.note.id };
    const review = Object.freeze({ ...details, id: proposal.id, amount, fee, expiresAt: summaryApprovalExpirationBlockNum(summary) });
    this.#review = { proposal, review, intent };
    return review;
  }

  async #sync({ fetchPrivateNotes = false } = {}): Promise<{ pending: boolean; nonce: number }> {
    await (fetchPrivateNotes ? this.client.sync() : this.client.syncChain());
    await this.account.syncState();
    const guardian = this.multisigs.guardianClient;
    const canonical = await guardian.getCanonicalNonce(this.id);
    const tail = await guardian.getStateTail(this.id);
    const local = await this.client.accounts.get(this.id);
    const nonce = Number(local?.nonce().asInt() ?? BigInt(canonical.nonce));
    await this.#reconcile(canonical.nonce);
    return { nonce, pending: tail.queue.length > 0 || !tail.acceptsSubmissions || nonce !== canonical.nonce || Boolean(this.#attempt) };
  }

  async #reconcile(canonicalNonce: number): Promise<void> {
    const attempt = this.#attempt;
    if (!attempt) return;
    const tip = await this.client.getSyncHeight();
    if (attempt.txId && attempt.scanFrom <= tip) {
      const records = await this.#rpc.syncTransactions(attempt.scanFrom, tip, [AccountId.fromHex(this.id)]);
      const record = records.find(item => item.id().toHex() === attempt.txId);
      if (record) {
        this.#receipt = { proposalId: attempt.proposalId, txId: attempt.txId, block: record.blockNum() };
        this.#attempt = undefined;
        return;
      }
      attempt.scanFrom = tip + 1;
    }
    const delta = await this.multisigs.guardianClient.getDelta(this.id, attempt.nonce).catch(error => {
      if (error instanceof GuardianHttpError && error.code === 'delta_not_found') return undefined;
      throw error;
    });
    const sameProposal = delta && summaryFrom(delta.deltaPayload.txSummary.data).toCommitment().toHex() === attempt.proposalId;
    const deltaStatus = delta?.status.status;
    if (sameProposal && deltaStatus === 'canonical') {
      this.#receipt = { proposalId: attempt.proposalId, txId: attempt.txId };
      this.#attempt = undefined;
      return;
    }
    const expiry = attempt.expiration ?? attempt.approvalExpiresAt;
    if (expiry !== undefined && tip >= expiry) {
      this.#expired = true;
      this.#attempt = undefined;
    } else if (deltaStatus === 'canonical' || (!attempt.txId && (!sameProposal || deltaStatus === 'discarded'))) {
      this.#attempt = undefined;
    } else {
      attempt.canRetryProof = Boolean(attempt.execution && !attempt.txId && sameProposal &&
        deltaStatus === 'candidate' && canonicalNonce + 1 === attempt.nonce);
    }
  }
}
