import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useDynamicClient, useGetWalletAccounts } from '@dynamic-labs-sdk/react-hooks';
import { isUserMissingMfaAuth, refreshAuth, type User } from '@dynamic-labs-sdk/client';
import { MonitorCheck, RefreshCw, Shield, WalletCards } from 'lucide-react';
import { midenConfig } from '../config.ts';
import { parseAssetAmount } from '../assets.ts';
import { pendingProfileStep, requireSignIn, requireWalletAccess, signInChallenges } from '../sign-in.ts';
import { embeddedEvmWallets, ensureEmbeddedWallets, externalEvmWallet, refreshWalletProfile } from '../wallets.ts';
import { connectMiden, PilotError, type AccountSnapshot, type HistoryPage, type MidenSession, type PrivateNoteDisclosure, type ProvingMode, type Review } from '@gotty/miden';
import { fromDynamicWallet, type StepUpChallenge } from '@gotty/miden/dynamic';
import { DeliveryDialog, DisclosureDialog, downloadNoteFile, isClaimed, saveDelivery, type ReceivedNoteFile } from './private-note.tsx';
import { saveOperation } from '../operation-store.ts';
import { SavedOperations, useSavedOperations } from './operation-journal.tsx';
import { approvalAttempt } from '../../../examples/shared/approvalAttempt.ts';
import { RecallablePayments } from '../../../examples/shared/RecallablePayments.tsx';
import { ProvingChoice } from '../../../examples/shared/Proving.tsx';
import { createRecallJournal, type RecallJournal } from '../../../examples/shared/recallablePaymentRecord.ts';
import { StepUp } from './auth.tsx';
import { supportsAuthenticator } from '../authenticator.ts';
import { AuthenticatorSetup } from './authenticator.tsx';
import { Dashboard, ReceiveDialog, ReviewDialog, SendDialog } from './dashboard.tsx';
import { AccessLayout, describeConnectionError, describeError, ErrorMessage, Header, Modal, type TransactionStage } from './shared.tsx';
import { claimCheckpoint } from '../funding/claim-journal.ts';
import { fundingKey, hasFunding } from '../funding/transfer-journal.ts';
import type { FundingWallet } from '../funding/wallet-preparation.ts';
import { WalletRequestError } from '@gotty/miden/miden/errors';

function FundingUnavailable({ open, close }: { open: boolean; close: () => void }) {
  const notice = <ErrorMessage>Could not load funding. Your saved transfers are unchanged. Reload the page when ready to try again.</ErrorMessage>;
  return open ? <Modal title="Fund account" onClose={close}>{notice}</Modal> : notice;
}

// Let Vite drop the entire session on the setup page when Dynamic is unconfigured.
const FundAccount = /* @__PURE__ */ lazy(() => import('../funding/fund-account.tsx').catch(() => ({ default: FundingUnavailable })));
type ClaimCheckpoint = Awaited<ReturnType<typeof claimCheckpoint>>;

const labels = {
  wallet: 'Preparing your Dynamic wallet…',
  dynamicProfile: 'Refreshing your Dynamic profile…',
  dynamicLookup: 'Checking your embedded EVM wallet…',
  dynamicCreate: 'Creating your embedded EVM wallet…',
  chooseWallet: 'Waiting for you to choose a wallet…',
  device: 'Checking device verification with Dynamic…',
  signIn: 'Verifying your Dynamic sign-in…',
  identity: 'Identifying your signer…',
  client: 'Starting Miden after the wallet signature…',
  guardian: 'Syncing Miden Testnet and looking up your account in Guardian…',
  recovery: 'Recovering your Miden account and public notes…',
  sync: 'Checking Miden Testnet…',
  prepare: 'Preparing transaction review…',
  activity: 'Loading earlier activity…',
  noteFile: 'Getting the note file from Guardian…',
  delivery: 'Delivering the private note…',
  importing: 'Checking the private note…',
  signing: 'Waiting for your wallet signature…',
  publishing: 'Checking the signed approval with Guardian…',
  abandonment: 'Requesting candidate abandonment from Guardian…',
  recallable: 'Reviewing a recallable payment…',
  proving: 'Generating the transaction proof…',
  submitting: 'Submitting to Miden…',
  confirming: 'Checking confirmation…',
};

type Stage = keyof typeof labels;

function verificationPurpose(stage?: Stage, review?: Review) {
  switch (stage) {
    case 'signIn': return 'Finish signing in to Dynamic.';
    case 'identity': return 'Identify your signing wallet.';
    case 'guardian': return 'Connect your Miden account to Guardian.';
    case 'recovery': return 'Authorize this session to recover your Miden account.';
    case 'abandonment': return 'Ask Guardian to abandon the reviewed candidate.';
    case 'recallable': return 'Authorize the reviewed recallable payment action.';
    case 'signing':
      if (review?.kind === 'claim') return 'Authorize this note claim.';
      if (review?.kind === 'send') return 'Authorize this transfer.';
      return 'Authorize the reviewed transaction.';
    default: return 'Verify this wallet signature.';
  }
}

export function newMetrics(startedAt = performance.now()) {
  return { startedAt, signatures: 0, authorizations: 0, verificationPrompts: 0,
    proofMs: undefined as number | undefined, submissionMs: undefined as number | undefined, recoveryMs: undefined as number | undefined,
    firstOperationMs: undefined as number | undefined, errors: {} as Record<string, number> };
}
type Metrics = ReturnType<typeof newMetrics>;

function Diagnostics({ metrics, proving }: { metrics: Metrics; proving: ProvingMode }) {
  const seconds = (ms?: number) => ms === undefined ? '—' : `${(ms / 1000).toFixed(1)} s`;
  return <details className="diagnostics">
    <summary>Pilot diagnostics</summary>
    <dl>
      <div><dt>Time to first receipt, including pauses</dt><dd>{seconds(metrics.firstOperationMs)}</dd></div>
      <div><dt>Account recovery</dt><dd>{seconds(metrics.recoveryMs)}</dd></div>
      <div><dt>Wallet signatures</dt><dd>{metrics.signatures}</dd></div>
      <div><dt>Signing verification prompts</dt><dd>{metrics.verificationPrompts}</dd></div>
      <div><dt>Transaction proving</dt><dd>{proving === 'local' ? 'This browser' : 'Remote prover'}</dd></div>
      <div><dt>Last proof stage</dt><dd>{seconds(metrics.proofMs)}</dd></div>
      <div><dt>Last submission stage</dt><dd>{seconds(metrics.submissionMs)}</dd></div>
      <div><dt>Authorizations requested</dt><dd>{metrics.authorizations}</dd></div>
      {Object.entries(metrics.errors).map(([stage, count]) => <div key={stage}><dt>Errors · {stage}</dt><dd>{count}</dd></div>)}
    </dl>
  </details>;
}

type EvmIdentity = { id: string; address: string };
type Binding = { lifetime: AbortController; identity?: EvmIdentity; funding?: FundingWallet; wallet?: MidenSession<ProvingMode>; recallJournal?: RecallJournal; detach?: () => void };
type Reconnect = { identity: EvmIdentity; accountId: string };

function sameWallet(left: EvmIdentity, right: EvmIdentity) {
  return left.id === right.id && left.address.toLowerCase() === right.address.toLowerCase();
}

type WalletPrompt =
  | { kind: 'methods'; choices: StepUpChallenge[]; choose: (choice: StepUpChallenge) => void; cancel: () => void }
  | { kind: 'verification'; id: number; challenge: StepUpChallenge; previousTotpAt?: number; finish: (submittedAt: number) => void; cancel: () => void }
  | { kind: 'disclosure'; data: PrivateNoteDisclosure<ProvingMode>; accept: (deliver: boolean) => void; cancel: () => void }
  | { kind: 'wallets'; wallets: readonly EvmIdentity[]; choose: (wallet: EvmIdentity) => void; cancel: () => void }
  | { kind: 'accounts'; ids: readonly string[]; choose: (id: string) => void; cancel: () => void };

export function Session({ user, deviceRequired, initialMetrics, onLogout }: {
  user: User; deviceRequired: boolean; initialMetrics?: Metrics; onLogout: () => void;
}) {
  const client = useDynamicClient();
  const userId = user.id;
  const login = user.sessionId;
  const [signInCredential] = useState(() => user.verifiedCredentials.find(credential => credential.id === user.lastVerifiedCredentialId));
  const externalCredential = signInCredential?.format === 'blockchain' && !signInCredential.embeddedWalletId ? signInCredential : undefined;
  const [metrics] = useState(() => initialMetrics ?? newMetrics());
  const { data: walletAccounts } = useGetWalletAccounts();
  const verifiedWallets = useCallback(() => {
    if (!externalCredential) return embeddedEvmWallets(client);
    const external = externalEvmWallet(client, externalCredential.id, externalCredential.address);
    return external ? [external] : [];
  }, [client, externalCredential]);
  const binding = useRef<Binding | null>(null);
  const operation = useRef<AbortController | null>(null);
  const challengeId = useRef(0);
  const lastTotpAt = useRef<number | undefined>(undefined);
  const activeStage = useRef<Stage | undefined>(undefined);
  const [wallet, setWallet] = useState<MidenSession<ProvingMode>>();
  const [proving, setProving] = useState<ProvingMode>('remote');
  const [evmAddress, setEvmAddress] = useState('');
  const [snapshot, setSnapshot] = useState<AccountSnapshot>();
  const [stage, setStage] = useState<Stage>();
  const [error, setError] = useState<string>();
  const [missingModule, setMissingModule] = useState(false);
  const [panel, setPanel] = useState<{ kind: 'send'; faucetId: string } | { kind: 'receive' | 'fund' } | { kind: 'delivery'; nonce: number; noteId: string; recipientId?: string }>();
  const [review, setReview] = useState<Review>();
  const [authorization, setAuthorization] = useState<{ id: string; publicationUnknown?: true; checkpoint?: ClaimCheckpoint }>();
  const [prompt, setPrompt] = useState<WalletPrompt>();
  const [reconnect, setReconnect] = useState<Reconnect>();
  const [pairing, setPairing] = useState(false);
  const [pairingBusy, setPairingBusy] = useState(false);
  const accessBusy = Boolean(stage || pairing || pairingBusy);
  const needsMfa = client.user?.id === userId && isUserMissingMfaAuth(client);
  const accessStep = deviceRequired ? 'device' : needsMfa ? 'signIn' : undefined;
  const canPair = import.meta.env.VITE_DYNAMIC_AUTHENTICATOR_SETUP === 'true' && !wallet && !externalCredential &&
    !deviceRequired && user.email && supportsAuthenticator(client);
  const [noteNotice, setNoteNotice] = useState<string>();
  const [deliver, setDeliver] = useState(true);
  // The last private payment approved here, if its note should be delivered.
  const undelivered = useRef<{ proposalId: string; noteId: string; submitted?: true }>(undefined);

  const stageStarted = useRef(0);
  const changeStage = useCallback((next?: Stage) => {
    const previous = activeStage.current;
    if (previous === next) return;
    const now = performance.now();
    if (previous === 'proving') metrics.proofMs = now - stageStarted.current;
    if (previous === 'submitting') metrics.submissionMs = now - stageStarted.current;
    stageStarted.current = now;
    activeStage.current = next;
    setStage(next);
  }, [metrics]);
  const trackRecallablePayment = useCallback((active: boolean) => {
    if (active) changeStage('recallable');
    else if (activeStage.current === 'recallable') changeStage();
  }, [changeStage]);

  const stop = useCallback(() => {
    const current = binding.current;
    binding.current = null;
    current?.detach?.();
    const pending = operation.current;
    operation.current = null;
    pending?.abort();
    current?.lifetime.abort();
    void current?.wallet?.close().catch(error => { if (import.meta.env.DEV) console.debug('Gotty store:', error); });
  }, []);

  useLayoutEffect(() => stop, [stop]);
  const clearWallet = useCallback(() => {
    stop();
    changeStage();
    setWallet(undefined);
    setEvmAddress('');
    setSnapshot(undefined);
    setNoteNotice(undefined);
    setPanel(undefined);
    setReview(undefined);
    setAuthorization(undefined);
    setPrompt(undefined);
    setError(undefined);
    setMissingModule(false);
    setReconnect(undefined);
    setPairing(false);
  }, [stop, changeStage]);

  // Finishing device verification also retires any pending verification request.
  useLayoutEffect(() => { clearWallet(); }, [deviceRequired, clearWallet]);
  // The binding owns even the wallet chooser and first signing prompt. A
  // separate sign-in verification has no binding and must remain usable.
  useLayoutEffect(() => {
    if (binding.current) clearWallet();
    else setReconnect(undefined);
  }, [login, clearWallet]);
  useLayoutEffect(() => { if (needsMfa && binding.current) clearWallet(); }, [needsMfa, clearWallet]);
  useLayoutEffect(() => { if (!canPair) setPairing(false); }, [canPair]);
  useLayoutEffect(() => {
    const identity = binding.current?.identity ?? reconnect?.identity;
    const expected = identity ? [identity] : prompt?.kind === 'wallets' ? prompt.wallets : [];
    if (!expected.length) return;
    const available = verifiedWallets();
    if (expected.some(candidate => !available.some(wallet => sameWallet(wallet, candidate)))) clearWallet();
  }, [walletAccounts, user.verifiedCredentials, verifiedWallets, reconnect, prompt, clearWallet]);

  const report = useCallback((failure: unknown, fallback: string | typeof describeConnectionError, context?: TransactionStage) => {
    if (failure instanceof DOMException && failure.name === 'AbortError') return;
    const key = (activeStage.current && labels[activeStage.current].replace(/…$/, '')) || 'Operation';
    metrics.errors[key] = (metrics.errors[key] ?? 0) + 1;
    const guidance = activeStage.current === 'dynamicProfile'
      ? 'Dynamic could not load your verified wallets. Check your connection. If this continues, sign out and sign in again with the same account.'
      : undefined;
    setError(typeof fallback === 'string' ? describeError(failure, fallback, context) : fallback(failure, key, guidance));
  }, [metrics]);

  function requestInput<T>(lifetime: AbortSignal, makePrompt: (finish: (value: T) => void, cancel: () => void) => WalletPrompt,
    canceled?: () => Error): Promise<T> {
    const signal = operation.current ? AbortSignal.any([lifetime, operation.current.signal]) : lifetime;
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      const clear = () => {
        signal.removeEventListener('abort', abort);
        setPrompt(current => current === next ? undefined : current);
      };
      const abort = () => { clear(); reject(signal.reason); };
      const cancel = () => { clear(); reject(canceled?.() ?? new DOMException('Action canceled', 'AbortError')); };
      const next = makePrompt(value => { clear(); resolve(value); }, cancel);
      signal.addEventListener('abort', abort, { once: true });
      setPrompt(next);
    });
  }

  const readSnapshot = useCallback(async (connected: MidenSession<ProvingMode>) => {
    const next = await connected.refresh();
    if (binding.current?.wallet !== connected) return;
    if (next.receipt) metrics.firstOperationMs ??= performance.now() - metrics.startedAt;
    setSnapshot(next);
  }, [metrics]);

  const refresh = useCallback(async () => {
    const current = binding.current;
    if (!current?.wallet || activeStage.current) return;
    setError(undefined);
    changeStage('sync');
    try { await readSnapshot(current.wallet); }
    catch (failure) { if (binding.current === current) report(failure, 'Unable to refresh Miden. Try again.'); }
    finally { if (binding.current === current) changeStage(); }
  }, [changeStage, readSnapshot, report]);

  useEffect(() => {
    if (!wallet) return;
    return wallet.watchAccount({
      signal: wallet.signal,
      onSnapshot(next) {
        if (binding.current?.wallet !== wallet) return;
        if (next.receipt) metrics.firstOperationMs ??= performance.now() - metrics.startedAt;
        setSnapshot(next);
      },
      onError(failure) {
        if (binding.current?.wallet === wallet && !activeStage.current) report(failure, 'Unable to refresh Miden. Try again.');
      },
    });
  }, [wallet, metrics, report]);

  const confirmDisclosure = (data: PrivateNoteDisclosure<ProvingMode>, signal: AbortSignal) =>
    requestInput<boolean>(signal, (finish, cancel) => ({ kind: 'disclosure', data, accept: next => { setDeliver(next); finish(true); }, cancel }));

  async function importNote({ noteId, bytes }: ReceivedNoteFile, faucetId: string) {
    const current = binding.current;
    const connected = current?.wallet;
    if (!connected || activeStage.current) return;
    changeStage('importing');
    setNoteNotice(undefined);
    setError(undefined);
    try {
      const result = await connected.importPrivateNote(bytes, noteId, { faucetId });
      if (binding.current !== current) return;
      setNoteNotice({
        imported: 'Private note imported. Select Claim to review it.',
        consumed: 'This private note has already been claimed.',
        'awaiting-inclusion': 'This note has not appeared on Miden yet. Import the file again after the sender’s payment confirms.',
      }[result.status]);
      setPanel(undefined);
      await readSnapshot(connected);
    } catch (failure) {
      if (binding.current === current) report(failure, 'Unable to import this private note.');
    } finally { if (binding.current === current) changeStage(); }
  }

  /** Read one thing at a time from this account. A wallet change discards the answer. */
  async function readAccount<T>(next: Stage, fallback: string, read: (connected: MidenSession<ProvingMode>) => Promise<T>, show: (value: T) => void) {
    const current = binding.current;
    const connected = current?.wallet;
    if (!connected || activeStage.current) return;
    changeStage(next);
    setNoteNotice(undefined);
    setError(undefined);
    try {
      const value = await read(connected);
      if (binding.current === current) show(value);
    } catch (failure) {
      if (binding.current === current) report(failure, fallback);
    } finally { if (binding.current === current) changeStage(); }
  }

  const downloadNote = (nonce: number, noteId: string) => readAccount('noteFile', 'Unable to get this note file. Try again.',
    connected => connected.getPrivateNoteFile({ nonce, noteId }), file => {
      if (!file || !('assets' in file)) throw new PilotError('Guardian did not return this private note. Try again.');
      downloadNoteFile(noteId, file.bytes, file.assets[0].faucetId);
      setNoteNotice('Note file downloaded.' + (isClaimed(noteId) ? '' : ' Share it with your recipient through a private channel.'));
    });

  const deliverNote = (nonce: number, noteId: string) => readAccount('delivery', 'Unable to deliver this note. Try again, or download its note file.',
    async connected => {
      // Another tab can find the claim while this dialog is open.
      if (isClaimed(noteId)) throw new PilotError('The recipient has already claimed this note.');
      if (!await connected.deliverPrivateNote({ nonce, noteId })) throw new PilotError('Miden has not confirmed this payment yet. Try again in a moment.');
      saveDelivery(noteId);
    }, () => setNoteNotice('Note delivered to Note Transport. A wallet that uses this service can find it the next time it syncs.'));

  // Deliver a payment submitted from this page once it confirms. If this fails, its row still offers Deliver note.
  useEffect(() => {
    const sent = undelivered.current;
    if (!sent?.submitted || activeStage.current || panel || review) return;
    const entry = snapshot?.history.find(({ outputNotes }) => outputNotes.some(({ noteId }) => noteId === sent.noteId));
    if (!entry) return;
    undelivered.current = undefined;
    void deliverNote(entry.nonce, sent.noteId);
  });

  const loadActivity = (cursor: string | undefined, show: (page: HistoryPage) => void) =>
    readAccount('activity', 'Unable to load earlier activity. Try again.', connected => connected.getHistory({ cursor }), show);

  async function chooseWallet(signal: AbortSignal): Promise<EvmIdentity> {
    const candidates = externalCredential ? verifiedWallets() : await ensureEmbeddedWallets(client, userId, signal, changeStage);
    signal.throwIfAborted();
    const wallets = candidates.map(({ id, address }) => ({ id, address }));
    if (!wallets.length) throw new PilotError(externalCredential
      ? 'Sign out and sign in again with an EVM wallet.'
      : 'No verified embedded EVM wallet was found during lookup. Try connecting again.');
    if (wallets.length === 1) return wallets[0];
    changeStage('chooseWallet');
    return requestInput<EvmIdentity>(signal, (choose, cancel) => ({ kind: 'wallets', wallets, choose, cancel }));
  }

  async function verify(challenge: StepUpChallenge, signal: AbortSignal, purpose: 'signIn' | 'signature' | 'spending') {
    const submittedAt = await requestInput<number>(signal, (finish, cancel) => {
      if (purpose !== 'signIn') metrics.verificationPrompts += 1;
      return { kind: 'verification', id: ++challengeId.current, challenge, finish, cancel,
        previousTotpAt: challenge.method === 'totp' ? lastTotpAt.current : undefined };
    }, purpose === 'spending' ? () => new WalletRequestError('wallet_request_rejected', 'MFA_CANCEL', undefined) : undefined);
    // Keep only the time of a completed check, including the one just used to sign in.
    if (challenge.method === 'totp') lastTotpAt.current = submittedAt;
  }

  async function connect(target?: Reconnect) {
    if (activeStage.current || binding.current || accessStep || pairing || pairingBusy) return;
    setError(undefined);
    if (!target) setReconnect(undefined);
    const current: Binding = { lifetime: new AbortController(), identity: target?.identity };
    binding.current = current;
    const signal = current.lifetime.signal;
    changeStage('wallet');
    // A tab can outlive a deployment. Only offer a reload for the exact import
    // that stopped this connection, never for a provider error or a payment.
    const failedImports = new Set<Error>();
    const trackImport = (event: VitePreloadErrorEvent) => failedImports.add(event.payload);
    window.addEventListener('vite:preloadError', trackImport, { signal });
    try {
      // Embedded discovery always refreshes under the wallet lock. Existing
      // selections only need a read when a cached profile step blocks access.
      if ((target || externalCredential) && pendingProfileStep(client, userId)) {
        changeStage('dynamicProfile');
        await refreshWalletProfile(client, userId, signal);
        signal.throwIfAborted();
      }
      const identity = target?.identity ?? await chooseWallet(signal);
      signal.throwIfAborted();
      requireWalletAccess(client, userId);
      const selected = verifiedWallets().find(wallet => sameWallet(wallet, identity));
      if (!selected) {
        setReconnect(undefined);
        throw new PilotError('This EVM wallet is no longer available. Select a verified wallet to connect again.');
      }
      current.identity = identity;
      current.funding = { client, selected, verify: (challenge, lifetime) =>
        verify(challenge, AbortSignal.any([signal, lifetime]), 'signature') };
      metrics.proofMs = undefined;
      metrics.submissionMs = undefined;
      metrics.verificationPrompts = 0;
      setEvmAddress(selected.address);
      changeStage('identity');
      const evmWallet = fromDynamicWallet({
        client, wallet: selected,
        onStepUp: (challenge, lifetime) => verify(challenge, AbortSignal.any([signal, lifetime]),
          activeStage.current === 'signing' ? 'spending' : 'signature'),
        onSignature: () => {
          if (binding.current !== current || operation.current?.signal.aborted) return;
          metrics.signatures += 1;
          if (!current.wallet && activeStage.current === 'identity') changeStage('client');
        },
      });
      let recoveryStarted = performance.now();
      const recallJournal = createRecallJournal(selected.address);
      current.recallJournal = recallJournal;
      const connected = await connectMiden({
        reconnect: { profile: JSON.stringify([userId, selected.verifiedCredentialId]), ...(login && { session: login }) },
        wallet: evmWallet, network: midenConfig, signal, proving, accountId: target?.accountId, noteFaucets: 'all',
        async onOperationUpdate(handle, operationSignal) {
          await recallJournal.update(handle, operationSignal);
          saveOperation(handle, operationSignal);
          // The transaction ID arrives just before submission. If a payment stops earlier, another device can finish it with another choice.
          if (handle.txId && undelivered.current?.proposalId === handle.proposalId) undelivered.current.submitted = true;
        },
        selectAccount: (ids, lifetime) => requestInput<string>(AbortSignal.any([signal, lifetime]),
          (choose, cancel) => ({ kind: 'accounts', ids, choose, cancel })),
        onProgress: next => {
          if (binding.current !== current || current.wallet) return;
          if (next === 'guardian') recoveryStarted = performance.now();
          changeStage(next);
        },
      });
      if (signal.aborted) {
        await connected.close();
        return;
      }
      current.wallet = connected;
      const ended = () => {
        if (binding.current !== current) return;
        const reason: unknown = connected.signal.reason;
        clearWallet();
        // Guardian or the browser can end the Miden session while the Dynamic wallet stays connected.
        if (reason instanceof PilotError) {
          if (verifiedWallets().some(wallet => sameWallet(wallet, identity))) setReconnect({ identity, accountId: connected.id });
          report(reason, reason.message);
        }
      };
      current.detach = () => connected.signal.removeEventListener('abort', ended);
      if (connected.signal.aborted) { ended(); return; }
      connected.signal.addEventListener('abort', ended, { once: true });
      if (connected.recovered) metrics.recoveryMs = performance.now() - recoveryStarted;
      setReconnect(undefined);
      setWallet(connected);
      changeStage('sync');
      await readSnapshot(connected);
    } catch (failure) {
      if (binding.current !== current) return;
      if (!current.wallet && failure instanceof Error && failedImports.has(failure)) setMissingModule(true);
      else report(failure, current.wallet ? 'Account connected. Select Refresh to check your balance and notes.' : describeConnectionError);
      if (!current.wallet) { stop(); changeStage(); }
    } finally {
      window.removeEventListener('vite:preloadError', trackImport);
      if (binding.current === current) changeStage();
    }
  }

  async function verifyAccess() {
    if (!accessStep || activeStage.current || binding.current || pairing || pairingBusy) return;
    const controller = new AbortController();
    operation.current = controller;
    changeStage(accessStep);
    setError(undefined);
    try {
      if (accessStep === 'device') {
        const response = await refreshAuth(client);
        if (!response.user || response.user.id !== userId) throw new Error('Dynamic did not return the signed-in user');
      } else {
        const choices = await signInChallenges(client, userId, controller.signal);
        const challenge = choices.length === 1 ? choices[0] : await requestInput<StepUpChallenge>(
          controller.signal, (choose, cancel) => ({ kind: 'methods', choices, choose, cancel }));
        await verify(challenge, controller.signal, 'signIn');
        controller.signal.throwIfAborted();
        requireSignIn(client, userId);
      }
    } catch (failure) {
      if (operation.current === controller) report(failure, accessStep === 'device'
        ? 'Unable to verify this device. Reopen the link in your email.'
        : 'Dynamic could not check your sign-in method. Try verifying your sign-in again.');
    } finally {
      if (operation.current === controller) { operation.current = null; changeStage(); }
    }
  }

  async function prepare(action: (connected: MidenSession<ProvingMode>) => Promise<Review>) {
    const current = binding.current;
    if (!wallet || current?.wallet !== wallet || activeStage.current) return;
    changeStage('prepare');
    setNoteNotice(undefined);
    setError(undefined);
    try {
      const prepared = await action(wallet);
      if (binding.current !== current) { wallet.cancelReview(prepared.id); return; }
      setReview(prepared);
      setPanel(undefined);
    } catch (failure) {
      if (binding.current === current) report(failure, 'Unable to prepare the transaction. Refresh your balance and try again.', 'prepare');
    } finally { if (binding.current === current) changeStage(); }
  }

  function cancelReview() {
    if (!wallet || binding.current?.wallet !== wallet || !review) return;
    // Let the SDK identify a cancellation before the spending prompt.
    wallet.cancelReview(review.id);
    operation.current?.abort();
    if (authorization?.publicationUnknown) setAuthorization({ id: review.id });
    setReview(undefined);
  }

  async function submit(action: Review | { kind: 'retry-proof' } | { kind: 'retry-submission'; txId: string }) {
    const current = binding.current;
    if (!wallet || current?.wallet !== wallet || activeStage.current) return;
    const controller = new AbortController();
    operation.current = controller;
    const approvedReview = action.kind === 'send' || action.kind === 'claim' ? action : undefined;
    const privateSend = approvedReview?.kind === 'send' && approvedReview.visibility === 'private';
    // Each approval replaces the last choice. Reopening an unfinished payment can bring back the same note.
    if (approvedReview) undelivered.current = privateSend && deliver ? { proposalId: approvedReview.id, noteId: approvedReview.noteId } : undefined;
    const resuming = Boolean(approvedReview && authorization?.publicationUnknown && authorization.id === approvedReview.id);
    const { progress, retained } = approvalAttempt(wallet.signal, controller.signal, next => {
      if (operation.current === controller && !controller.signal.aborted) changeStage(resuming && next === 'signing' ? 'publishing' : next);
    });
    changeStage(resuming ? 'publishing' : approvedReview ? 'signing' : 'sync');
    setError(undefined);
    let checkpoint = resuming ? authorization?.checkpoint : undefined;
    try {
      if (action.kind === 'retry-submission') {
        setSnapshot(previous => previous && { ...previous, retrySubmission: undefined });
        await wallet.retrySubmission(action.txId, controller.signal, progress);
      } else if (action.kind === 'retry-proof') {
        await wallet.retryProof(controller.signal, progress);
      } else if (resuming) {
        await wallet.resumeSignedApproval(action.id, controller.signal, progress, checkpoint?.verify);
      } else {
        const notes = snapshot?.fungibleNotes ?? snapshot?.notes;
        const sender = action.kind === 'claim' ? notes?.find(note => note.id === action.noteId)?.sender : undefined;
        checkpoint = await claimCheckpoint(wallet, evmAddress, action, controller.signal, sender);
        const authorize = () => {
          controller.signal.throwIfAborted();
          setAuthorization({ id: action.id });
          metrics.authorizations += 1;
          return wallet.authorize(action.id, controller.signal, progress, checkpoint?.verify);
        };
        if (checkpoint?.withPrompt) await checkpoint.withPrompt(authorize);
        else await authorize();
      }
      if (privateSend && binding.current === current) {
        setNoteNotice(deliver ? 'Private payment sent. Keep this page open. Gotty delivers the note when the payment confirms.'
          : 'Private payment sent. When it appears in Confirmed activity, download its note file and share it with your recipient.');
      }
    } catch (failure) {
      const claimError = await checkpoint?.reject(failure);
      const reason = approvedReview && retained(failure, approvedReview.id, resuming);
      if (binding.current === current && approvedReview && reason) {
        setAuthorization({ id: approvedReview.id, publicationUnknown: true, checkpoint });
        if (reason === 'startup') report(failure, 'The local prover could not start. Resume this approval to try again.', 'submit');
        operation.current = null;
        changeStage();
        return;
      }
      if (binding.current === current) {
        const stage = activeStage.current === 'signing' ? 'signing' : 'submit';
        report(claimError ?? failure, 'The transaction was interrupted. Checking its status before retrying.', stage);
      }
    }
    if (binding.current !== current) return;
    if (approvedReview) {
      wallet.cancelReview(approvedReview.id);
      setAuthorization({ id: approvedReview.id });
      setReview(undefined);
    }
    try {
      changeStage('confirming');
      await readSnapshot(wallet);
    } catch (failure) {
      if (binding.current !== current) return;
      setSnapshot(previous => previous && { ...previous, pending: true });
      report(failure, 'Unable to confirm the transaction status. Select Refresh to check again.');
    } finally {
      if (operation.current === controller) { operation.current = null; changeStage(); }
    }
  }

  async function runCandidateRequest(action: () => Promise<void>) {
    const current = binding.current;
    if (!current?.wallet || current.wallet !== wallet || activeStage.current || review || panel) {
      throw new Error('Finish the current wallet action before requesting candidate abandonment.');
    }
    changeStage('abandonment');
    try { await action(); }
    finally { if (binding.current === current) changeStage(); }
  }

  const onSignOut = () => { clearWallet(); onLogout(); };
  const blocked = stage === 'proving' || stage === 'submitting' || stage === 'confirming';
  const currentSnapshot = snapshot?.receipt && authorization && snapshot.receipt.proposalId !== authorization.id
    ? { ...snapshot, receipt: undefined } : snapshot;

  const journalBusy = Boolean(stage || panel || review);
  const journal = useSavedOperations(wallet, journalBusy, currentSnapshot?.pending);
  const showFunding = () => { setError(undefined); setPanel({ kind: 'fund' }); };
  const funding = binding.current?.funding;

  return <>
    <Header identity={(externalCredential ? externalCredential.address : user.email) ?? undefined} onLogout={onSignOut} />
    {missingModule && !wallet && !accessStep ? <AccessLayout>
      <h1>Reload Gotty to reconnect</h1>
      <ErrorMessage>Gotty could not load a wallet module. This tab may be using an older version.</ErrorMessage>
      <p className="intro">Reload the page, then select Connect to Miden. Reloading won’t request a signature.</p>
      <button className="button primary connect" onClick={() => window.location.reload()}>
        <RefreshCw size={18} /> Reload Gotty
      </button>
    </AccessLayout> : accessStep || !wallet ? <AccessLayout>
      <span className="section-icon">{deviceRequired ? <MonitorCheck size={24} /> : <WalletCards size={24} />}</span>
      <h1>{deviceRequired ? 'Verify this device' : needsMfa ? 'Finish signing in' : 'Connect your Miden account'}</h1>
      <p className="intro">{deviceRequired ? 'Open the verification link Dynamic sent to your email.' :
        needsMfa ? 'Verify your Dynamic sign-in before connecting to Miden. This step only verifies your account.' :
        reconnect ? 'Recover your Miden account with the same EVM wallet.' : 'Use your wallet to create or recover your Miden account.'}</p>
      {reconnect && <div className="address-group"><span>EVM wallet</span><code>{reconnect.identity.address}</code>
        <span>Miden account</span><code>{reconnect.accountId}</code></div>}
      {!accessStep && <ProvingChoice mode={proving} remoteUrl={midenConfig.proverUrl} disabled={Boolean(stage)} onChange={setProving} />}
      {stage && <div className="notice info" role="status"><RefreshCw size={17} className="rotating" />{labels[stage]}</div>}
      {pairingBusy && !pairing && <div className="notice info" role="status">Waiting for Dynamic to finish the setup request…</div>}
      {error && <ErrorMessage>{error}</ErrorMessage>}
      <button className="button primary connect" disabled={accessBusy} onClick={() => void (accessStep ? verifyAccess() : connect(reconnect))}>
        <Shield size={18} /> {deviceRequired ? 'Check device verification' : needsMfa ? 'Verify sign-in' : reconnect ? 'Reconnect to Miden' : 'Connect to Miden'}
      </button>
      {canPair && <button className="text-button setup-link" disabled={accessBusy}
        onClick={() => { setError(undefined); setPairing(true); }}>Set up authenticator</button>}
      {!accessStep && reconnect && !externalCredential && verifiedWallets().length > 1 &&
        <button className="text-button" disabled={accessBusy} onClick={() => void connect()}>Choose another wallet</button>}
    </AccessLayout> : <>
      <Dashboard key={wallet.id} wallet={wallet} evmAddress={evmAddress} snapshot={currentSnapshot} busy={Boolean(stage)} paused={journalBusy}
        pendingOperations={journal.pendingOperations}
        status={stage && labels[stage]} noteNotice={noteNotice} error={panel || review ? undefined : error} refresh={() => void refresh()}
        retryProof={() => void submit({ kind: 'retry-proof' })} retrySubmission={txId => void submit({ kind: 'retry-submission', txId })}
        send={faucetId => { setError(undefined); setPanel({ kind: 'send', faucetId }); }}
        receive={() => { setError(undefined); setPanel({ kind: 'receive' }); }}
        fund={showFunding}
        funding={funding && (panel?.kind === 'fund' || hasFunding(fundingKey(evmAddress, wallet.id))) &&
          <Suspense fallback={<p role="status">Loading funding routes…</p>}>
            <FundAccount key={evmAddress + wallet.id} binding={funding} wallet={wallet} balance={currentSnapshot?.balance ?? 0n} open={panel?.kind === 'fund'}
              history={currentSnapshot?.history}
              paused={Boolean(stage || review || (panel && panel.kind !== 'fund'))} canClaim={Boolean(currentSnapshot && !currentSnapshot.pending)}
              show={showFunding} close={() => { setPanel(undefined); setError(undefined); }} error={error} clearError={() => setError(undefined)}
              claim={(noteId, amount, faucetId) => void prepare(async connected => {
                const next = await connected.prepareClaim(noteId, { faucetId });
                if (next.kind === 'claim' && next.visibility === 'public' && next.amount === amount &&
                    next.noteId === noteId && next.faucetId === faucetId) return next;
                connected.cancelReview(next.id);
                throw new PilotError('This claim does not match the delivered note.');
              })} />
          </Suspense>}
        claim={(id, faucetId) => void prepare(connected => connected.prepareClaim(id, { faucetId, confirmDisclosure }))}
        downloadNote={(nonce, noteId) => void downloadNote(nonce, noteId)}
        deliverNote={(nonce, noteId, recipientId) => { setError(undefined); setNoteNotice(undefined); setPanel({ kind: 'delivery', nonce, noteId, recipientId }); }}
        loadActivity={(cursor, show) => void loadActivity(cursor, show)} />
      <div className="wallet-tools">
        {binding.current?.recallJournal && <RecallablePayments key={evmAddress + wallet.id} wallet={evmAddress} session={wallet} journal={binding.current.recallJournal}
          observedBlock={currentSnapshot?.syncHeight} canPrepare={Boolean(currentSnapshot && !currentSnapshot.pending)}
          disabled={Boolean((stage && stage !== 'recallable') || panel || review)} onActiveChange={trackRecallablePayment} />}
        <SavedOperations key={wallet.id + evmAddress} wallet={wallet} evmAddress={evmAddress} busy={journalBusy}
          journal={journal} observedBlock={currentSnapshot?.syncHeight} canonicalNonce={currentSnapshot?.guardian.nonce} runOwnerAction={runCandidateRequest} />
        <Diagnostics metrics={metrics} proving={wallet.proving ?? proving} />
      </div>
      {panel?.kind === 'receive' && <ReceiveDialog address={wallet.address} nativeFaucetId={wallet.tokenId} close={() => setPanel(undefined)}
        refresh={() => void refresh()} importFile={(file, issuer) => void importNote(file, issuer)} busy={Boolean(stage)} error={error} />}
      {panel?.kind === 'delivery' && <DeliveryDialog recipientId={panel.recipientId} busy={Boolean(stage)} error={error} delivered={noteNotice}
        accept={() => void deliverNote(panel.nonce, panel.noteId)} close={() => { setPanel(undefined); setError(undefined); }} />}
      {panel?.kind === 'send' && <SendDialog faucetId={panel.faucetId} close={() => { setPanel(undefined); setError(undefined); }}
        prepare={(address, amount, visibility) => void prepare(connected => {
          const payment = { to: address, amount: parseAssetAmount(amount, panel.faucetId), faucetId: panel.faucetId };
          return visibility === 'private'
            ? connected.prepareSend({ ...payment, visibility, confirmDisclosure })
            : connected.prepareSend(payment);
        })} busy={Boolean(stage)} error={error} />}
      {review && <ReviewDialog review={review} accountAddress={wallet.address} observedBlock={currentSnapshot?.syncHeight}
        proving={wallet.proving ?? proving} deliver={deliver} resumeApproval={Boolean(authorization?.publicationUnknown && authorization.id === review.id)}
        error={error} stage={stage && labels[stage]} authorize={() => void submit(review)} cancel={blocked ? undefined : cancelReview} />}
    </>}
    {canPair && pairing && <AuthenticatorSetup client={client} userId={userId} busy={pairingBusy}
      setBusy={setPairingBusy} close={() => setPairing(false)} />}
    {prompt?.kind === 'disclosure' && <DisclosureDialog data={prompt.data} accept={prompt.accept} cancel={prompt.cancel} />}
    {prompt?.kind === 'methods' && <Modal title="Choose how to sign in" onClose={prompt.cancel}>
      <div className="form-stack">{prompt.choices.map(choice =>
        <button className="button secondary" key={choice.method} onClick={() => prompt.choose(choice)}>
          {choice.method === 'passkey' ? 'Passkey' : 'Authenticator app'}
        </button>
      )}</div>
    </Modal>}
    {prompt?.kind === 'verification' && <StepUp key={prompt.id} purpose={panel?.kind === 'fund' ? 'Verify this funding transaction.' : verificationPurpose(stage, review)} signIn={stage === 'signIn'}
      challenge={prompt.challenge} previousTotpAt={prompt.previousTotpAt} finish={prompt.finish} cancel={prompt.cancel} />}
    {prompt?.kind === 'wallets' && <Modal title="Choose an EVM wallet" onClose={prompt.cancel}>
      <div className="form-stack">{prompt.wallets.map(wallet =>
        <button className="button secondary" key={wallet.id} onClick={() => prompt.choose(wallet)}><code>{wallet.address}</code></button>
      )}</div>
    </Modal>}
    {prompt?.kind === 'accounts' && <Modal title="Choose a Miden account" onClose={prompt.cancel}>
      <div className="form-stack">{prompt.ids.map(id =>
        <button className="button secondary" key={id} onClick={() => prompt.choose(id)}><code>{id}</code></button>
      )}</div>
    </Modal>}
  </>;
}
