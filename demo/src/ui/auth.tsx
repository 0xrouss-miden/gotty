import { useState, type FormEvent } from 'react';
import { sendEmailOTP, verifyOTP, type DynamicClient } from '@dynamic-labs-sdk/client';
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

export function StepUp({ purpose, challenge, finish, cancel }: {
  purpose: string; challenge: StepUpChallenge; finish: () => void; cancel: () => void;
}) {
  const [sent, setSent] = useState(challenge.method !== 'email');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      if (!sent && challenge.send) {
        await challenge.send();
        setSent(true);
      } else {
        await challenge.verify(code.trim());
        finish();
      }
    } catch (failure) {
      setError(describeError(failure, 'Dynamic could not complete verification. Try again.'));
    } finally { setBusy(false); }
  }

  return <Modal title="Verify with Dynamic" onClose={cancel}>
    <form className="form-stack" onSubmit={event => void submit(event)}>
      <p>{purpose}</p>
      {challenge.method === 'passkey' ? <p className="muted">Approve the signature with your passkey.</p> : sent ? <label>
        {challenge.method === 'email' ? 'Verification code from your email' : 'Verification code from your authenticator app'}
        <input autoComplete="one-time-code" autoFocus inputMode="numeric" pattern="[0-9]{6}" maxLength={6} placeholder="000000" required value={code} onChange={e => setCode(e.target.value)} disabled={busy} />
      </label> : <p className="muted">Dynamic requires an email code to authorize the signature.</p>}
      {error && <ErrorMessage>{error}</ErrorMessage>}
      <button className="button primary" disabled={busy}>{challenge.method === 'passkey' && <Fingerprint size={18} />}{sent ? (busy ? 'Verifying…' : 'Verify') : (busy ? 'Sending code…' : 'Send code')}</button>
    </form>
  </Modal>;
}
