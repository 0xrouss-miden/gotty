import { useEffect, useRef, useState, type FormEvent } from 'react';
import { MfaInvalidOtpError, sendEmailOTP, verifyOTP, type DynamicClient } from '@dynamic-labs-sdk/client';
import { Fingerprint, KeyRound, Shield, WalletCards } from 'lucide-react';
import type { StepUpChallenge } from '@gotty/miden/dynamic';
import { describeError, ErrorMessage, Modal } from './shared.tsx';
import { WalletLogin } from './wallet-login.tsx';

type OTP = Awaited<ReturnType<typeof sendEmailOTP>>;

export function Login({ client, onStart, onError }: {
  client: DynamicClient; onStart: () => void; onError: (method: 'Email sign-in' | 'Wallet sign-in') => void;
}) {
  const [email, setEmail] = useState('');
  const [otp, setOtp] = useState<OTP>();
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [showWallets, setShowWallets] = useState(false);

  async function send(resend: boolean) {
    setBusy(true);
    setError('');
    if (!resend) onStart();
    try {
      setOtp(await sendEmailOTP({ email: email.trim() }, client));
      setCode('');
    } catch (failure) {
      onError('Email sign-in');
      setError(describeError(failure, 'Unable to send the code. Try again.'));
    } finally { setBusy(false); }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || showWallets) return;
    if (!otp) return send(false);
    setBusy(true);
    setError('');
    try {
      await verifyOTP({ otpVerification: otp, verificationToken: code.trim() }, client);
    } catch (failure) {
      onError('Email sign-in');
      setError(describeError(failure, 'Unable to verify the code. Check it or request a new one.'));
    } finally { setBusy(false); }
  }

  return <>
    <span className="section-icon">{otp ? <KeyRound size={24} /> : <Shield size={24} />}</span>
    <h1>{otp ? 'Verify your email' : 'Sign in to your Miden account'}</h1>
    {otp && <p className="intro">Enter the code sent to <strong>{email.trim()}</strong>.</p>}
    <form className="form-stack" onSubmit={event => void submit(event)}>
      {otp ? <label key="otp">Sign-in code
        <input autoComplete="one-time-code" autoFocus inputMode="numeric" pattern="[0-9]{6}" maxLength={6} placeholder="000000" required value={code} onChange={e => setCode(e.target.value)} disabled={busy} />
      </label> : <label key="email">Email address
        <input type="email" autoComplete="email" placeholder="you@example.com" required value={email} onChange={e => setEmail(e.target.value)} disabled={busy} />
      </label>}
      {error && <ErrorMessage>{error}</ErrorMessage>}
      <button className="button primary" disabled={busy}>{busy ? 'Please wait…' : otp ? 'Verify code' : 'Send code'}</button>
      {otp ? <div className="form-links">
        <button type="button" className="text-button" disabled={busy} onClick={() => { setOtp(undefined); setCode(''); setError(''); }}>Change email</button>
        <button type="button" className="text-button" disabled={busy} onClick={() => void send(true)}>Resend code</button>
      </div> : <button type="button" className="button secondary" disabled={busy} onClick={() => setShowWallets(true)}>
        <WalletCards size={18} /> Sign in with a wallet
      </button>}
    </form>
    {showWallets && <WalletLogin client={client} onStart={onStart} onError={() => onError('Wallet sign-in')}
      onClose={() => setShowWallets(false)} />}
  </>;
}

// RFC 6238 recommends 30-second steps. Only the user's authenticator knows its actual rollover.
function secondsUntilChange(previous?: number) {
  if (previous === undefined) return 0;
  const now = Date.now();
  const period = 30_000;
  const next = previous - previous % period + period;
  return now < previous || now >= next ? 0 : Math.ceil((next - now) / 1000);
}

export function StepUp({ purpose, signIn, challenge, previousTotpAt, finish, cancel }: {
  purpose: string; signIn: boolean; challenge: StepUpChallenge; previousTotpAt?: number; finish: (submittedAt: number) => void; cancel: () => void;
}) {
  const [sent, setSent] = useState(challenge.method !== 'email');
  const totp = challenge.method === 'totp';
  const [seconds, setSeconds] = useState(() => secondsUntilChange(previousTotpAt));
  const waiting = totp && seconds > 0;
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!waiting) return;
    const timer = window.setInterval(() => setSeconds(secondsUntilChange(previousTotpAt)), 250);
    return () => window.clearInterval(timer);
  }, [previousTotpAt, waiting]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (waiting || pending.current) return;
    pending.current = true;
    setBusy(true);
    setError('');
    try {
      if (!sent && challenge.send) {
        await challenge.send();
        setSent(true);
      } else {
        const code = new FormData(event.currentTarget).get('code');
        event.currentTarget.reset();
        const submittedAt = Date.now();
        await challenge.verify(typeof code === 'string' ? code.trim() : '');
        finish(submittedAt);
      }
    } catch (failure) {
      setError(totp && failure instanceof MfaInvalidOtpError
        ? 'Dynamic could not verify this code. If you already used it, wait for the code to change and enter the new one.'
        : describeError(failure, 'Dynamic could not complete verification. Try again.'));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  return <Modal title="Verify with Dynamic" onClose={signIn && busy ? undefined : cancel}>
    <p>{purpose}</p>
    {waiting ? <div className="form-stack">
      <p role="status">Your last code was accepted. Wait for a new code in your authenticator app.</p>
      <span role="timer" className="muted">Next code expected in {seconds} {seconds === 1 ? 'second' : 'seconds'}.</span>
      <button type="button" className="button secondary" onClick={() => setSeconds(0)}>My code has changed</button>
    </div> : <form className="form-stack" onSubmit={event => void submit(event)}>
      {totp && <p className="muted">{signIn ? 'Use a fresh code. You can connect your wallet after signing in.' :
        'Use a fresh code for each signature. If the last code is still showing, wait for it to change.'}</p>}
      {challenge.method === 'passkey' ? <p className="muted">{signIn ? 'Use your passkey to sign in.' : 'Approve the signature with your passkey.'}</p> : sent ? <label>
        {challenge.method === 'email' ? 'Verification code from your email' : 'Verification code from your authenticator app'}
        <input name="code" autoComplete={totp ? 'off' : 'one-time-code'} autoFocus inputMode="numeric" pattern="[0-9]{6}" maxLength={6} placeholder="000000" required disabled={busy} />
      </label> : <p className="muted">Dynamic requires an email code to authorize the signature.</p>}
      {error && <ErrorMessage>{error}</ErrorMessage>}
      <button className="button primary" disabled={busy}>{challenge.method === 'passkey' && <Fingerprint size={18} />}{sent ? (busy ? 'Verifying…' : 'Verify') : (busy ? 'Sending code…' : 'Send code')}</button>
    </form>}
  </Modal>;
}
