import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useDynamicClient, useGetWalletAccounts } from '@dynamic-labs-sdk/react-hooks';
import { refreshAuth, type User } from '@dynamic-labs-sdk/client';
import { MonitorCheck, RefreshCw, Shield, WalletCards } from 'lucide-react';
import { midenConfig } from '../config.ts';
import { embeddedEvmWallets, ensureEmbeddedWallets, externalEvmWallet } from '../dynamic.ts';
import { connectMiden, GuardianSessionEndedError, parseAmount, PilotError, type MidenSession, type Progress, type Review, type Snapshot } from '@gotty/miden';
import { fromDynamicWallet, requireDynamicUser, type StepUpChallenge } from '@gotty/miden/dynamic';
import { StepUp } from './auth.tsx';
import { Dashboard, ReceiveDialog, ReviewDialog, SendDialog } from './dashboard.tsx';
import { AccessLayout, describeError, ErrorMessage, Header, Modal } from './shared.tsx';

const labels = {
  wallet: 'Preparing your EVM wallet…',
  identity: 'Identifying your signer…',
  guardian: 'Looking up your account in Guardian…',
  recovery: 'Recovering account state and public notes…',
  sync: 'Checking Miden Testnet…',
  prepare: 'Preparing transaction review…',
  signing: 'Waiting for your wallet signature…',
  proving: 'Generating the transaction proof…',
  submitting: 'Submitting to Miden…',
  confirming: 'Checking confirmation…',
};

type Stage = keyof typeof labels;
export function newMetrics(startedAt = performance.now()) {
  return { startedAt, signatures: 0, authorizations: 0, recoveryMs: undefined as number | undefined,
    firstOperationMs: undefined as number | undefined, errors: {} as Record<string, number> };
}
type Metrics = ReturnType<typeof newMetrics>;

function Diagnostics({ metrics }: { metrics: Metrics }) {
  const seconds = (ms?: number) => ms === undefined ? '—' : `${(ms / 1000).toFixed(1)} s`;
  return <details className="diagnostics">
    <summary>Pilot diagnostics</summary>
    <dl>
      <div><dt>First confirmation</dt><dd>{seconds(metrics.firstOperationMs)}</dd></div>
      <div><dt>Account recovery</dt><dd>{seconds(metrics.recoveryMs)}</dd></div>
      <div><dt>Wallet signatures</dt><dd>{metrics.signatures}</dd></div>
      <div><dt>Authorizations requested</dt><dd>{metrics.authorizations}</dd></div>
      {Object.entries(metrics.errors).map(([stage, count]) => <div key={stage}><dt>Errors · {stage}</dt><dd>{count}</dd></div>)}
    </dl>
  </details>;
}

type EvmIdentity = { id: string; address: string };
type Binding = { lifetime: AbortController; identity?: EvmIdentity; wallet?: MidenSession; detach?: () => void };
type Reconnect = { identity: EvmIdentity; accountId: string };

function sameWallet(left: EvmIdentity, right: EvmIdentity) {
  return left.id === right.id && left.address.toLowerCase() === right.address.toLowerCase();
}

type WalletPrompt =
  | { kind: 'verification'; id: number; challenge: StepUpChallenge; finish: () => void; cancel: () => void }
  | { kind: 'wallets'; wallets: readonly EvmIdentity[]; choose: (wallet: EvmIdentity) => void; cancel: () => void }
  | { kind: 'accounts'; ids: readonly string[]; choose: (id: string) => void; cancel: () => void };

export function Session({ user, deviceRequired, initialMetrics, onLogout }: {
  user: User; deviceRequired: boolean; initialMetrics?: Metrics; onLogout: () => void;
}) {
  const client = useDynamicClient();
  const userId = user.id;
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
  const activeStage = useRef<Stage | undefined>(undefined);
  const [wallet, setWallet] = useState<MidenSession>();
  const [evmAddress, setEvmAddress] = useState('');
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [stage, setStage] = useState<Stage>();
  const [error, setError] = useState<string>();
  const [panel, setPanel] = useState<'send' | 'receive'>();
  const [review, setReview] = useState<Review>();
  const [prompt, setPrompt] = useState<WalletPrompt>();
  const [reconnect, setReconnect] = useState<Reconnect>();

  const changeStage = useCallback((next?: Stage) => {
    activeStage.current = next;
    setStage(next);
  }, []);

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
    setPanel(undefined);
    setReview(undefined);
    setPrompt(undefined);
    setError(undefined);
    setReconnect(undefined);
  }, [stop, changeStage]);

  // Finishing device verification also retires any pending verification request.
  useLayoutEffect(() => { clearWallet(); }, [deviceRequired, clearWallet]);
  useLayoutEffect(() => {
    const identity = binding.current?.identity ?? reconnect?.identity;
    const expected = identity ? [identity] : prompt?.kind === 'wallets' ? prompt.wallets : [];
    if (!expected.length) return;
    const available = verifiedWallets();
    if (expected.some(candidate => !available.some(wallet => sameWallet(wallet, candidate)))) clearWallet();
  }, [walletAccounts, user.verifiedCredentials, verifiedWallets, reconnect, prompt, clearWallet]);

  const report = useCallback((failure: unknown, fallback: string) => {
    if (failure instanceof DOMException && failure.name === 'AbortError') return;
    const key = (activeStage.current && labels[activeStage.current].replace(/…$/, '')) || 'Operation';
    metrics.errors[key] = (metrics.errors[key] ?? 0) + 1;
    setError(describeError(failure, fallback));
  }, [metrics]);

  function requestInput<T>(lifetime: AbortSignal, makePrompt: (finish: (value: T) => void, cancel: () => void) => WalletPrompt): Promise<T> {
    const signal = operation.current ? AbortSignal.any([lifetime, operation.current.signal]) : lifetime;
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      const clear = () => {
        signal.removeEventListener('abort', cancel);
        setPrompt(current => current === next ? undefined : current);
      };
      const cancel = () => { clear(); reject(new DOMException('Action canceled', 'AbortError')); };
      const next = makePrompt(value => { clear(); resolve(value); }, cancel);
      signal.addEventListener('abort', cancel, { once: true });
      setPrompt(next);
    });
  }

  const readSnapshot = useCallback(async (connected: MidenSession) => {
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
    if (!wallet || !snapshot?.pending) return;
    const timer = window.setInterval(() => { if (binding.current?.wallet === wallet) void refresh(); }, 10_000);
    return () => window.clearInterval(timer);
  }, [wallet, snapshot?.pending, refresh]);

  async function chooseWallet(signal: AbortSignal): Promise<EvmIdentity> {
    const candidates = externalCredential ? verifiedWallets() : await ensureEmbeddedWallets(client, userId, signal);
    signal.throwIfAborted();
    const wallets = candidates.map(({ id, address }) => ({ id, address }));
    if (!wallets.length) throw new PilotError('Sign out and sign in again with an EVM wallet.');
    if (wallets.length === 1) return wallets[0];
    return requestInput<EvmIdentity>(signal, (choose, cancel) => ({ kind: 'wallets', wallets, choose, cancel }));
  }

  async function connect(target?: Reconnect) {
    if (activeStage.current || binding.current || deviceRequired) return;
    setError(undefined);
    if (!target) setReconnect(undefined);
    const current: Binding = { lifetime: new AbortController(), identity: target?.identity };
    binding.current = current;
    const signal = current.lifetime.signal;
    changeStage('wallet');
    try {
      const identity = target?.identity ?? await chooseWallet(signal);
      signal.throwIfAborted();
      requireDynamicUser(client, userId);
      const selected = verifiedWallets().find(wallet => sameWallet(wallet, identity));
      if (!selected) {
        setReconnect(undefined);
        throw new PilotError('This EVM wallet is no longer available. Select a verified wallet to connect again.');
      }
      current.identity = identity;
      setEvmAddress(selected.address);
      changeStage('identity');
      const evmWallet = fromDynamicWallet({
        client, wallet: selected,
        onStepUp: (challenge, lifetime) => requestInput<void>(AbortSignal.any([signal, lifetime]),
          (finish, cancel) => ({ kind: 'verification', id: ++challengeId.current, challenge, finish, cancel })),
        onSignature: () => { if (binding.current === current && !operation.current?.signal.aborted) metrics.signatures += 1; },
      });
      let recoveryStarted = performance.now();
      const connected = await connectMiden({
        wallet: evmWallet, network: midenConfig, signal, accountId: target?.accountId,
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
        if (reason instanceof GuardianSessionEndedError) {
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
      report(failure, 'Unable to connect your account. Try again.');
      if (!current.wallet) { stop(); changeStage(); }
    } finally { if (binding.current === current) changeStage(); }
  }

  async function checkDevice() {
    if (!deviceRequired || activeStage.current) return;
    const controller = new AbortController();
    operation.current = controller;
    changeStage('sync');
    setError(undefined);
    try {
      const response = await refreshAuth(client);
      if (!response.user || response.user.id !== userId) throw new Error('Dynamic did not return the signed-in user');
    } catch (failure) {
      if (operation.current === controller) report(failure, 'Unable to verify this device. Reopen the link in your email.');
    } finally {
      if (operation.current === controller) { operation.current = null; changeStage(); }
    }
  }

  async function prepare(action: (connected: MidenSession) => Promise<Review>) {
    const current = binding.current;
    if (!wallet || current?.wallet !== wallet || activeStage.current) return;
    changeStage('prepare');
    setError(undefined);
    try {
      const prepared = await action(wallet);
      if (binding.current !== current) { wallet.cancelReview(prepared.id); return; }
      setReview(prepared);
      setPanel(undefined);
    } catch (failure) {
      if (binding.current === current) report(failure, 'Unable to prepare the transaction. Refresh your balance and try again.');
    } finally { if (binding.current === current) changeStage(); }
  }

  function cancelReview() {
    if (!wallet || binding.current?.wallet !== wallet || !review) return;
    operation.current?.abort();
    wallet.cancelReview(review.id);
    setReview(undefined);
  }

  async function submit(approvedReview?: Review) {
    const current = binding.current;
    if (!wallet || current?.wallet !== wallet || activeStage.current) return;
    const controller = new AbortController();
    operation.current = controller;
    const progress: Progress = next => {
      if (operation.current === controller && !controller.signal.aborted) changeStage(next);
    };
    changeStage(approvedReview ? 'signing' : 'sync');
    setError(undefined);
    try {
      if (approvedReview) {
        metrics.authorizations += 1;
        await wallet.authorize(approvedReview.id, controller.signal, progress);
      } else {
        await wallet.retryProof(controller.signal, progress);
      }
    } catch (failure) {
      if (binding.current === current) report(failure, 'The transaction was interrupted. Checking its status before retrying.');
    }
    if (binding.current !== current) return;
    if (approvedReview) {
      wallet.cancelReview(approvedReview.id);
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

  const onSignOut = () => { clearWallet(); onLogout(); };
  const blocked = stage === 'proving' || stage === 'submitting' || stage === 'confirming';

  return <>
    <Header identity={(externalCredential ? externalCredential.address : user.email) ?? undefined} onLogout={onSignOut} />
    {deviceRequired || !wallet ? <AccessLayout>
      <span className="section-icon">{deviceRequired ? <MonitorCheck size={24} /> : <WalletCards size={24} />}</span>
      <h1>{deviceRequired ? 'Verify this device' : 'Connect your Miden account'}</h1>
      <p className="intro">{deviceRequired ? 'Open the verification link Dynamic sent to your email.' :
        reconnect ? 'Recover your Miden account with the same EVM wallet.' : 'Use your wallet to create or recover your Miden account.'}</p>
      {reconnect && <div className="address-group"><span>EVM wallet</span><code>{reconnect.identity.address}</code>
        <span>Miden account</span><code>{reconnect.accountId}</code></div>}
      {stage && <div className="notice info" role="status"><RefreshCw size={17} className="rotating" />{labels[stage]}</div>}
      {error && <ErrorMessage>{error}</ErrorMessage>}
      <button className="button primary connect" disabled={Boolean(stage)} onClick={() => void (deviceRequired ? checkDevice() : connect(reconnect))}>
        <Shield size={18} /> {deviceRequired ? 'Check device verification' : reconnect ? 'Reconnect to Miden' : 'Connect to Miden'}
      </button>
      {reconnect && !externalCredential && verifiedWallets().length > 1 &&
        <button className="text-button" disabled={Boolean(stage)} onClick={() => void connect()}>Choose another wallet</button>}
    </AccessLayout> : <>
      <Dashboard wallet={wallet} evmAddress={evmAddress} snapshot={snapshot} busy={Boolean(stage)}
        status={stage && labels[stage]} error={panel === 'send' ? undefined : error} refresh={() => void refresh()} retryProof={() => void submit()}
        send={() => { setError(undefined); setPanel('send'); }} receive={() => setPanel('receive')}
        claim={id => void prepare(connected => connected.prepareClaim(id))} />
      <Diagnostics metrics={metrics} />
      {panel === 'receive' && <ReceiveDialog address={wallet.address} close={() => setPanel(undefined)} refresh={() => void refresh()} />}
      {panel === 'send' && <SendDialog close={() => { setPanel(undefined); setError(undefined); }}
        prepare={(address, amount) => void prepare(connected => connected.prepareSend({ to: address, amount: parseAmount(amount) }))} busy={Boolean(stage)} error={error} />}
      {review && <ReviewDialog review={review} stage={stage && labels[stage]} authorize={() => void submit(review)} cancel={blocked ? undefined : cancelReview} />}
    </>}
    {prompt?.kind === 'verification' && <StepUp key={prompt.id} challenge={prompt.challenge} finish={prompt.finish} cancel={prompt.cancel} />}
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
