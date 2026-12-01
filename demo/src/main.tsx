import { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { logout, isDeviceRegistrationRequired } from '@dynamic-labs-sdk/client';
import { DynamicProvider, useDynamicClient, useInitStatus, useSessionExpiresAt, useUser } from '@dynamic-labs-sdk/react-hooks';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { environmentId } from './config.ts';
import { completeDeviceRedirect, createPilotDynamic } from '@gotty/miden-dynamic/dynamic';
import { Login } from './ui/auth.tsx';
import { newMetrics, Session } from './ui/session.tsx';
import { AccessLayout, ErrorMessage, Header } from './ui/shared.tsx';
import './styles.css';

function App() {
  const client = useDynamicClient();
  const { data: init } = useInitStatus();
  const { data: user } = useUser();
  const { data: expiry } = useSessionExpiresAt();
  const [loginMetrics, setLoginMetrics] = useState<ReturnType<typeof newMetrics>>();
  const registrationStarted = useRef(false);
  const [registrationReady, setRegistrationReady] = useState(false);
  const [logoutState, setLogoutState] = useState<'signing-out' | 'error'>();
  const [expired, setExpired] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (init !== 'finished' || registrationStarted.current) return;
    registrationStarted.current = true;
    void completeDeviceRedirect(client).catch(error => {
      if (import.meta.env.DEV) console.debug('Dynamic device registration:', error);
      setError('The verification link has expired or has already been used. Sign in again.');
    }).finally(() => setRegistrationReady(true));
  }, [client, init]);

  useEffect(() => {
    setExpired(false);
    if (!user || !expiry) return;
    const timer = window.setTimeout(() => setExpired(true), Math.max(0, expiry.getTime() - Date.now()));
    return () => window.clearTimeout(timer);
  }, [user, expiry]);

  useEffect(() => {
    if (user && registrationReady) setLoginMetrics(undefined);
  }, [user, registrationReady]);

  async function signOut() {
    setError('');
    setLogoutState('signing-out');
    try {
      await logout(client);
      setLoginMetrics(undefined);
      setLogoutState(undefined);
    } catch {
      setLogoutState('error');
    }
  }

  if (user && registrationReady && !logoutState && !expired) {
    return <Session key={user.id} user={user} initialMetrics={loginMetrics}
      deviceRequired={isDeviceRegistrationRequired(user)} onLogout={() => void signOut()} />;
  }

  return <>
    <Header />
    <AccessLayout>
      {error && <ErrorMessage>{error}</ErrorMessage>}
      {expired || logoutState ? <>
        <h1>{expired ? 'Your session has expired' : logoutState === 'error' ? 'Unable to sign out of Dynamic' : 'Signing out…'}</h1>
        {logoutState !== 'signing-out' && <button className="button primary connect" onClick={() => void signOut()}>{expired ? 'Sign in again' : 'Retry sign-out'}</button>}
      </> : init === 'failed' ? <>
        <h1>Dynamic is unavailable</h1>
        <button className="button primary connect" onClick={() => window.location.reload()}>Try again</button>
      </> : registrationReady ? <Login client={client}
        onStart={() => { setLoginMetrics(newMetrics()); setError(''); }}
        onError={method => setLoginMetrics(previous => {
          const metrics = previous ?? newMetrics();
          const failures = (metrics.errors[method] ?? 0) + 1;
          return { ...metrics, errors: { ...metrics.errors, [method]: failures } };
        })} />
        : <h1 role="status">Connecting to Dynamic…</h1>}
    </AccessLayout>
  </>;
}

const root = createRoot(document.getElementById('root')!);
if (environmentId) {
  const client = createPilotDynamic(environmentId);
  const query = new QueryClient();
  root.render(<QueryClientProvider client={query}><DynamicProvider client={client}><App /></DynamicProvider></QueryClientProvider>);
} else {
  root.render(<><Header /><AccessLayout><h1>Set up the pilot</h1><p className="intro">Set <code>VITE_DYNAMIC_ENVIRONMENT_ID</code> in <code>.env.local</code> to enable sign-in.</p></AccessLayout></>);
}
