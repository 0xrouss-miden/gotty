import { useCallback, useEffect, useRef, useState } from 'react';
import { useDynamicClient, useGetWalletAccounts } from '@dynamic-labs-sdk/react-hooks';
import { refreshAuth, type User } from '@dynamic-labs-sdk/client';
import { MonitorCheck, RefreshCw, Shield, WalletCards } from 'lucide-react';
import { midenConfig } from '../config.ts';
import { embeddedEvmWallet, ensureEmbeddedWallet, externalEvmWallet, openDynamicSigner, type StepUpChallenge } from '@gotty/miden-dynamic/dynamic';
import { PilotError } from '@gotty/miden-dynamic/miden/errors';
import type { MidenPilotWallet, Review, Snapshot } from '@gotty/miden-dynamic/miden';
import { StepUp } from './auth.tsx';
import { Dashboard, ReceiveDialog, ReviewDialog, SendDialog } from './dashboard.tsx';
import { AccessLayout, describeError, ErrorMessage, Header } from './shared.tsx';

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

type Verification = { challenge: StepUpChallenge; finish: () => void; cancel: () => void };

export function Session({ user, deviceRequired, initialMetrics, onLogout }: {
  user: User; deviceRequired: boolean; initialMetrics?: Metrics; onLogout: () => void;
}) {
  const client = useDynamicClient();
  const userId = user.id;
  const [signInCredential] = useState(() => user.verifiedCredentials.find(credential => credential.id === user.lastVerifiedCredentialId));
  const externalCredentialId = signInCredential?.format === 'blockchain' && !signInCredential.embeddedWalletId ? signInCredential.id : undefined;
  const [metrics] = useState(() => initialMetrics ?? newMetrics());
  const { data: walletAccounts } = useGetWalletAccounts();
  const selectedWallet = walletAccounts && (externalCredentialId ? externalEvmWallet(client, externalCredentialId) : embeddedEvmWallet(client));
  const walletId = selectedWallet?.id;
  const binding = useRef<{ lifetime: AbortController; wallet?: MidenPilotWallet; walletId?: string } | null>(null);
  const operation = useRef<AbortController | null>(null);
  const activeStage = useRef<Stage | undefined>(undefined);
  const [wallet, setWallet] = useState<MidenPilotWallet>();
  const [evmAddress, setEvmAddress] = useState('');
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [stage, setStage] = useState<Stage>();
  const [error, setError] = useState<string>();
  const [panel, setPanel] = useState<'send' | 'receive'>();
  const [review, setReview] = useState<Review>();
  const [verification, setVerification] = useState<Verification>();

  const stop = useCallback(() => {
    const current = binding.current;
    binding.current = null;
    current?.lifetime.abort();
    void current?.wallet?.close().catch(error => { if (import.meta.env.DEV) console.debug('Gotty store:', error); });
  }, []);

  useEffect(() => stop, [stop]);
  useEffect(() => {
    const previous = binding.current?.walletId;
    if (!deviceRequired && (!previous || previous === walletId || walletAccounts === undefined)) return;
    stop();
    setWallet(undefined);
    setEvmAddress('');
    setSnapshot(undefined);
    setPanel(undefined);
    setReview(undefined);
  }, [deviceRequired, walletAccounts, walletId, stop]);

  const changeStage = useCallback((next?: Stage) => {
    activeStage.current = next;
    setStage(next);
  }, []);

  const report = useCallback((failure: unknown, fallback: string) => {
    if (failure instanceof DOMException && failure.name === 'AbortError') return;
    const key = (activeStage.current && labels[activeStage.current].replace(/…$/, '')) || 'Operation';
    metrics.errors[key] = (metrics.errors[key] ?? 0) + 1;
    setError(describeError(failure, fallback));
  }, [metrics]);

  function requestStepUp(challenge: StepUpChallenge, lifetime: AbortSignal): Promise<void> {
    const signal = operation.current ? AbortSignal.any([lifetime, operation.current.signal]) : lifetime;
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      function settle(success: boolean) {
        signal.removeEventListener('abort', cancel);
        setVerification(undefined);
        if (success) resolve();
        else reject(new DOMException('Verification canceled', 'AbortError'));
      }
      const cancel = () => settle(false);
      signal.addEventListener('abort', cancel, { once: true });
      setVerification({ challenge, finish: () => settle(true), cancel });
    });
  }

  const readSnapshot = useCallback(async (connected: MidenPilotWallet) => {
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
    catch (failure) { report(failure, 'Unable to refresh Miden. Try again.'); }
    finally { changeStage(); }
  }, [changeStage, readSnapshot, report]);

  useEffect(() => {
    if (!snapshot?.pending) return;
    const timer = window.setInterval(() => { void refresh(); }, 10_000);
    return () => window.clearInterval(timer);
  }, [snapshot?.pending, refresh]);

  async function connect() {
    if (activeStage.current) return;
    setError(undefined);
    const current: NonNullable<typeof binding.current> = { lifetime: new AbortController() };
    binding.current = current;
    const signal = current.lifetime.signal;
    changeStage('wallet');
    try {
      const selected = externalCredentialId ? externalEvmWallet(client, externalCredentialId) : await ensureEmbeddedWallet(client, userId, signal);
      if (!selected) throw new PilotError('Sign out and sign in again with an EVM wallet.');
      current.walletId = selected.id;
      setEvmAddress(selected.address);
      changeStage('identity');
      const { signer, assertActive } = await openDynamicSigner({
        client, userId, wallet: selected, signal,
        onStepUp: challenge => requestStepUp(challenge, signal),
        onSignature: () => { metrics.signatures += 1; },
      });
      const { MidenPilotWallet } = await import('@gotty/miden-dynamic/miden');
      const recoveryStarted = performance.now();
      const connected = await MidenPilotWallet.open(midenConfig, signer, assertActive, changeStage);
      if (signal.aborted) {
        await connected.close();
        return;
      }
      current.wallet = connected;
      if (connected.recovered) metrics.recoveryMs = performance.now() - recoveryStarted;
      setWallet(connected);
      changeStage('sync');
      await readSnapshot(connected);
    } catch (failure) {
      if (!current.wallet) stop();
      report(failure, 'Unable to connect your account. Try again.');
    } finally { changeStage(); }
  }

  async function checkDevice() {
    if (activeStage.current) return;
    changeStage('sync');
    setError(undefined);
    try {
      const response = await refreshAuth(client);
      if (!response.user) throw new Error('Dynamic did not return a user');
    } catch (failure) { report(failure, 'Unable to verify this device. Reopen the link in your email.'); }
    finally { changeStage(); }
  }

  async function prepare(action: (connected: MidenPilotWallet) => Promise<Review>) {
    if (!wallet || activeStage.current) return;
    changeStage('prepare');
    setError(undefined);
    try {
      setReview(await action(wallet));
      setPanel(undefined);
    } catch (failure) { report(failure, 'Unable to prepare the transaction. Refresh your balance and try again.'); }
    finally { changeStage(); }
  }

  function cancelReview() {
    if (!wallet || !review) return;
    operation.current?.abort();
    wallet.cancelReview(review.id);
    setReview(undefined);
  }

  async function submit(approvedReview?: Review) {
    if (!wallet || activeStage.current) return;
    const controller = new AbortController();
    operation.current = controller;
    changeStage(approvedReview ? 'signing' : 'sync');
    setError(undefined);
    try {
      if (approvedReview) {
        metrics.authorizations += 1;
        await wallet.authorize(approvedReview.id, controller.signal, changeStage);
      } else {
        await wallet.retryProof(controller.signal, changeStage);
      }
    } catch (failure) { report(failure, 'The transaction was interrupted. Checking its status before retrying.'); }
    finally {
      operation.current = null;
      if (approvedReview) {
        wallet.cancelReview(approvedReview.id);
        setReview(undefined);
      }
    }
    try {
      if (binding.current?.wallet === wallet) {
        changeStage('confirming');
        await readSnapshot(wallet);
      }
    } catch (failure) {
      setSnapshot(previous => previous && { ...previous, pending: true });
      report(failure, 'Unable to confirm the transaction status. Select Refresh to check again.');
    } finally { changeStage(); }
  }

  const onSignOut = () => { stop(); onLogout(); };
  const blocked = stage === 'proving' || stage === 'submitting' || stage === 'confirming';

  return <>
    <Header identity={(externalCredentialId ? signInCredential?.address : user.email) ?? undefined} onLogout={onSignOut} />
    {deviceRequired || !wallet ? <AccessLayout>
      <span className="section-icon">{deviceRequired ? <MonitorCheck size={24} /> : <WalletCards size={24} />}</span>
      <h1>{deviceRequired ? 'Verify this device' : 'Connect your Miden account'}</h1>
      <p className="intro">{deviceRequired ? 'Open the verification link Dynamic sent to your email.' : 'Use your wallet to create or recover your Miden account.'}</p>
      {stage && <div className="notice info" role="status"><RefreshCw size={17} className="rotating" />{labels[stage]}</div>}
      {error && <ErrorMessage>{error}</ErrorMessage>}
      <button className="button primary connect" disabled={Boolean(stage)} onClick={() => void (deviceRequired ? checkDevice() : connect())}><Shield size={18} /> {deviceRequired ? 'Check device verification' : 'Connect to Miden'}</button>
    </AccessLayout> : <>
      <Dashboard wallet={wallet} evmAddress={evmAddress} snapshot={snapshot} busy={Boolean(stage)}
        status={stage && labels[stage]} error={panel === 'send' ? undefined : error} refresh={() => void refresh()} retryProof={() => void submit()}
        send={() => { setError(undefined); setPanel('send'); }} receive={() => setPanel('receive')}
        claim={id => void prepare(connected => connected.prepareClaim(id))} />
      <Diagnostics metrics={metrics} />
      {panel === 'receive' && <ReceiveDialog address={wallet.address} close={() => setPanel(undefined)} refresh={() => void refresh()} />}
      {panel === 'send' && <SendDialog close={() => { setPanel(undefined); setError(undefined); }}
        prepare={(address, amount) => void prepare(connected => connected.prepareSend(address, amount))} busy={Boolean(stage)} error={error} />}
      {review && <ReviewDialog review={review} stage={stage && labels[stage]} authorize={() => void submit(review)} cancel={blocked ? undefined : cancelReview} />}
    </>}
    {verification && <StepUp challenge={verification.challenge} finish={verification.finish} cancel={verification.cancel} />}
  </>;
}
