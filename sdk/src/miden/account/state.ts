import { Account, AccountInterface, NetworkId, type MidenClient, type RpcClient } from '@miden-sdk/miden-sdk';
import { GuardianHttpError, type GuardianHttpClient } from '@openzeppelin/guardian-client';
import { AccountInspector, isLikelyNetworkError, type Multisig } from '@openzeppelin/miden-multisig-client';
import type { MidenNetworkName } from '../network.ts';
import { recordScope } from '../deployment.ts';
import { supportsSigner } from './open.ts';
import { syncPublicChain } from './verify.ts';
import { canonicalWord } from '../address.ts';
import { whileActive } from '../../lifetime.ts';
import { listFungibleNotes, readVault } from './assets.ts';
import type { createAccountAuthority } from '../guardian/authority.ts';
import { AccountConflictError, PilotError } from '../errors.ts';
import { nativeHandleScope, withNativeHandles } from '../native-handles.ts';
import { NoteSearch, type SearchedNotes } from './note-search.ts';
import type { AccountSnapshot } from './types.ts';
import type { TransactionLifecycle } from '../transactions/lifecycle.ts';

type AccountServices = {
  account: Multisig;
  authority: Pick<ReturnType<typeof createAccountAuthority>, 'signal' | 'signer' | 'assertActive'>;
  client: MidenClient;
  guardian: GuardianHttpClient;
  rpc: RpcClient;
  transactions: Pick<TransactionLifecycle, 'pending' | 'reconcile' | 'snapshot'>;
  network: MidenNetworkName;
  address: string;
  tokenId: string;
  noteFaucets?: 'all' | ReadonlySet<string>;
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

/** How long an account can wait for earlier payments before it opens without them. */
const searchWaitMs = 2_000;

/** The observer owns scheduling. This reader owns the opening policy, note recovery
 * and the scoped native account used to compare local, Guardian and chain state.
 */
export class AccountState {
  readonly #io: AccountServices;
  readonly #id: string;
  readonly #openingCommitment: string;
  readonly guardianCommitment: string;
  readonly #guardianScheme: Multisig['guardianScheme'];
  #search?: NoteSearch;

  constructor(io: AccountServices) {
    this.#io = io;
    const { account } = io;
    this.#id = account.accountId;
    this.#openingCommitment = withNativeHandles(own => own(account.account.to_commitment()).toHex());
    this.guardianCommitment = canonicalWord(account.guardianCommitment);
    this.#guardianScheme = account.guardianScheme;
  }

  matchesCandidateAccount(account: Account): boolean {
    return account.isPrivate() && this.#matchesSigningPolicy(account) &&
      withNativeHandles(own => own(account.nonce()).asInt() !== 0n || own(account.to_commitment()).toHex() === this.#openingCommitment);
  }

  #matchesSigningPolicy(account: Account): boolean {
    // The pinned inspector checks the guarded-multisig auth_tx procedure before reading its policy.
    const policy = AccountInspector.fromAccount(account);
    return policy.numSigners === 1 && policy.signerCommitments.length === 1 &&
      supportsSigner(policy, this.#io.authority.signer) && policy.guardianScheme === this.#guardianScheme &&
      !!policy.guardianCommitment && canonicalWord(policy.guardianCommitment) === this.guardianCommitment;
  }

  async fungibleBalances(check: () => void): Promise<{ faucetId: string; amount: string }[]> {
    const guardian = this.#io.guardian;
    const head = await guardian.getCanonicalNonce(this.#id);
    check();
    const changed = () => new AccountConflictError('account_state_changed');
    if (head.accountId !== this.#id || !Number.isSafeInteger(head.nonce) || head.nonce < 0) throw changed();
    const nonce = BigInt(head.nonce), commitment = canonicalWord(head.commitment);
    const scope = nativeHandleScope(), { own } = scope;
    try {
      let account = await this.#io.client.accounts.get(this.#id);
      if (account) own(account);
      check();
      const localNonce = account ? own(account.nonce()).asInt() : undefined;
      if (account && own(account.id()).toString() !== this.#id) throw changed();
      if (localNonce !== undefined && localNonce > nonce) throw changed();
      if (account && localNonce === nonce && own(account.to_commitment()).toHex() !== commitment) throw changed();
      if (!account || localNonce !== nonce) {
        if (nonce === 0n) throw changed();
        const state = await guardian.getState(this.#id);
        check();
        if (state.accountId !== this.#id || canonicalWord(state.commitment) !== commitment) throw changed();
        // Another device advanced the private account. Verify this snapshot without changing our store.
        account = own(Account.deserialize(Uint8Array.from(atob(state.stateJson.data), char => char.charCodeAt(0))));
        if (own(account.id()).toString() !== this.#id || own(account.nonce()).asInt() !== nonce ||
            own(account.to_commitment()).toHex() !== commitment) throw changed();
      }
      if (!this.#matchesSigningPolicy(account)) throw changed();
      const vault = own(account.vault());
      if (nonce === 0n && (commitment !== this.#openingCommitment || vault.assets().map(own).length)) throw changed();
      const proof = own(await this.#io.rpc.getAccountProof(own(account.id())));
      check();
      const onChain = own(proof.accountCommitment()).toHex();
      const undeployed = nonce === 0n && onChain === '0x' + '0'.repeat(64);
      if (own(proof.accountId()).toString() !== this.#id || (!undeployed && onChain !== commitment)) throw changed();
      const tail = await guardian.getStateTail(this.#id);
      check();
      if (tail.queue.length || tail.acceptsSubmissions !== true) throw new AccountConflictError('account_busy');
      if (tail.state.accountId !== this.#id || canonicalWord(tail.state.commitment) !== commitment) throw changed();
      return vault.fungibleAssets().map(own).map(asset => ({
        faucetId: own(asset.faucetId()).toBech32(NetworkId[this.#io.network](), AccountInterface.BasicWallet),
        amount: asset.amount().toString(),
      }));
    } finally { scope.close(); }
  }

  /** Prepare a new session store. Most searches end during the wait, so the first snapshot has their payments. */
  async recoverPublicNotes(saved?: Partial<SearchedNotes> | null, save?: (searched: SearchedNotes) => void): Promise<void> {
    const { client, rpc, authority: { signal, assertActive } } = this.#io;
    assertActive();
    const height = await client.getSyncHeight();
    assertActive();
    const search = this.#search = new NoteSearch({ rpc, accountId: this.#id, height, check: assertActive, saved, save });
    const wait = AbortSignal.any([signal, AbortSignal.timeout(searchWaitMs)]);
    await Promise.all([
      whileActive(wait, () => search.resume()).catch(() => undefined),
      // An app can claim a private note by its saved ID before the first refresh. That refresh reports a failed sync.
      client.sync().then(summary => { summary.free?.(); }, () => undefined),
    ]);
  }

  /** Add the earlier payments found so far. Returns false while there may be more. */
  async importFoundNotes(): Promise<boolean> {
    if (!this.#search) return true;
    void this.#search.resume();
    return this.#search.importFound(this.#io.client);
  }

  async snapshot(): Promise<AccountSnapshot> {
    const recoveryIncomplete = !await this.importFoundNotes();
    const { pending, localCommitment, canonical, syncHeight, assets, balance, nonce } = await this.#withSync(
      { fetchPrivateNotes: true }, ({ pending, localCommitment, canonical, syncHeight }, local) => {
        if (!local || !localCommitment) throw new PilotError('Account unavailable. Try again in a moment.');
        return { pending, localCommitment, canonical, syncHeight, ...readVault(local, this.#io.tokenId) };
      },
    );
    this.#io.authority.assertActive();
    const available = await listFungibleNotes(this.#io.client, this.#id);
    const notes = available.filter(note => note.faucetId === this.#io.tokenId).map(({ id, sender, amount, visibility }) => ({ id, sender, amount, visibility }));
    const selected = this.#io.noteFaucets;
    this.#io.authority.assertActive();
    const history = await this.#io.account.deltaHistory({ limit: 12 }).catch(error => {
      this.#io.authority.assertActive();
      if (error instanceof GuardianHttpError ? error.status >= 500 || error.isRetryable()
        : isLikelyNetworkError(error) || (error instanceof TypeError && error.message === 'fetch failed')) return;
      throw error;
    });
    this.#io.authority.assertActive();
    const expiresAt = this.#io.guardian.getSession()?.expiresAt;
    this.#io.authority.assertActive();
    const recoveryError = recoveryIncomplete && this.#search?.error;
    return {
      ...recordScope(this.#io.network),
      account: { id: this.#id, address: this.#io.address, nonce, commitment: localCommitment, assets },
      guardian: { nonce: canonical.nonce, commitment: canonical.commitment }, syncHeight,
      ...(selected === undefined ? {} : { fungibleNotes: selected === 'all' ? available : available.filter(note => selected.has(note.faucetId)) }),
      notes, history: history?.entries ?? [], balance,
      ...(!history && { historyUnavailable: true }),
      ...(expiresAt !== undefined && { guardianSessionExpiresAt: expiresAt }),
      pending, ...this.#io.transactions.snapshot(),
      recoveryIncomplete, ...(recoveryError && { recoveryError }),
    };
  }

  sync(options: Pick<SyncOptions, 'signal' | 'forResubmission'>) {
    return this.#withSync(options, state => state);
  }

  withReadyAccount<T>(signal: AbortSignal, use: (account: ReadyAccount) => Promise<T>): Promise<T> {
    return this.#withSync({ signal }, ({ pending, nonce, localCommitment }, local) => {
      this.#io.authority.assertActive();
      signal.throwIfAborted();
      if (pending) throw new AccountConflictError('account_busy');
      if (!local || !localCommitment) throw new PilotError('Account unavailable. Try again in a moment.');
      return use({ nonce, local, localCommitment });
    });
  }

  /** The browser owns these WASM handles until the last asynchronous account check finishes. */
  async #withSync<T>(
    { fetchPrivateNotes = false, forResubmission = false, signal = this.#io.authority.signal }: SyncOptions,
    read: (state: SyncedState, local?: Account) => T | Promise<T>,
  ): Promise<T> {
    signal.throwIfAborted();
    const summary = await (fetchPrivateNotes ? this.#io.client.sync() : syncPublicChain(this.#io.client));
    const syncHeight = withNativeHandles(own => own(summary).blockNum());
    signal.throwIfAborted();
    await this.#io.account.syncState();
    signal.throwIfAborted();
    const guardian = this.#io.guardian;
    const preflight = fetchPrivateNotes ? undefined : await guardian.getCanonicalNonce(this.#id);
    signal.throwIfAborted();
    const tail = await guardian.getStateTail(this.#id);
    signal.throwIfAborted();
    // Another device can advance the canonical account between these two Guardian reads.
    if (tail.state.accountId !== this.#id ||
        (preflight && !tail.queue.length && canonicalWord(preflight.commitment) !== canonicalWord(tail.state.commitment))) {
      throw new AccountConflictError('account_state_changed');
    }
    const local = await this.#io.client.accounts.get(this.#id);
    try {
      signal.throwIfAborted();
      const localNonce = local ? withNativeHandles(own => Number(own(local.nonce()).asInt())) : undefined;
      const localCommitment = local ? withNativeHandles(own => own(local.to_commitment()).toHex()) : undefined;
      // An empty tail is the canonical state. A matching commitment binds the nonce too.
      const matchesTail = fetchPrivateNotes && !tail.queue.length && localNonce !== undefined &&
        Number.isSafeInteger(localNonce) && localCommitment === canonicalWord(tail.state.commitment);
      const canonical = preflight ?? (matchesTail
        ? { accountId: this.#id, nonce: localNonce, commitment: tail.state.commitment }
        : await guardian.getCanonicalNonce(this.#id));
      signal.throwIfAborted();
      if (canonical.accountId !== this.#id || !Number.isSafeInteger(canonical.nonce) || canonical.nonce < 0) {
        throw new AccountConflictError('account_state_changed');
      }
      const nonce = localNonce ?? canonical.nonce;
      await this.#io.transactions.reconcile(canonical, localCommitment, forResubmission);
      const pending = tail.queue.length > 0 || !tail.acceptsSubmissions || nonce !== canonical.nonce ||
        localCommitment !== canonicalWord(canonical.commitment) || this.#io.transactions.pending;
      return await read({ nonce, pending, localCommitment, canonical, syncHeight }, local ?? undefined);
    } finally { local?.free?.(); }
  }
}
