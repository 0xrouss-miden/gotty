import { useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import type { DynamicClient } from '@dynamic-labs-sdk/client';
import { QRCodeCanvas } from 'qrcode.react';
import { authenticatorSetup, PairingError, type PairingStep } from '../authenticator.ts';
import { ErrorMessage, Modal } from './shared.tsx';

type Setup = ReturnType<typeof authenticatorSetup>;

// This dialog only pairs a first authenticator. No wallet scope, replacement or recovery-code rotation.
export function AuthenticatorSetup({ client, userId, busy, setBusy, close }: {
  client: DynamicClient; userId: string; busy: boolean; setBusy: (value: boolean) => void; close: () => void;
}) {
  const [step, setStep] = useState<PairingStep>({ kind: 'checking' });
  const [error, setError] = useState('');
  const active = useRef<Setup | null>(null);
  const pending = useRef<Setup | null>(null);

  async function run(action: (setup: Setup) => Promise<PairingStep>) {
    const setup = active.current;
    if (!setup || pending.current === setup) return;
    pending.current = setup;
    setBusy(true);
    setError('');
    try {
      const next = await action(setup);
      setup.check();
      setStep(next);
    } catch (failure) {
      if (active.current !== setup) return;
      if (!(failure instanceof PairingError && failure.retry)) setStep({ kind: 'stopped' });
      if (failure instanceof PairingError) setError(failure.message);
      else if (failure instanceof DOMException && failure.name === 'AbortError') {
        setError('The Dynamic session changed. Check your sign-in before continuing.');
      } else {
        setError('Setup stopped. Check your sign-in and device verification before reopening setup.');
      }
    } finally {
      // The dialog can close while a request is pending. Keep the session blocked until it settles.
      if (pending.current === setup) {
        pending.current = null;
        setBusy(false);
      }
    }
  }

  useLayoutEffect(() => {
    const controller = new AbortController();
    active.current = authenticatorSetup(client, userId, controller.signal);
    void run(setup => setup.inspect());
    return () => { active.current = null; controller.abort(); };
  }, [client, userId]);

  function verify(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const code = new FormData(event.currentTarget).get('code');
    event.currentTarget.reset();
    if (typeof code !== 'string' || !/^\d{6}$/.test(code)) return;
    if (step.kind === 'scan') void run(setup => setup.verifyDevice(step.id, code));
    if (step.kind === 'email' && step.verification) {
      const verification = step.verification;
      void run(setup => setup.verifyEmail(verification, code));
    }
  }

  return <Modal title="Set up authenticator" onClose={close}>
    <div className="form-stack authenticator">
      {step.kind === 'checking' && <p role="status">Checking your Dynamic account…</p>}
      {step.kind === 'ready' && <>
        <p>Add an authenticator to the Dynamic sandbox account for <strong>{client.user?.email}</strong>. You may need it for future sign-ins and wallet signatures.</p>
        <p className="muted">Have your phone ready. Keep the QR code private and stop screen sharing before continuing.</p>
        <button className="button primary" disabled={busy} onClick={() => void run(setup => setup.register())}>Show pairing QR code</button>
      </>}
      {step.kind === 'email' && !step.verification && <>
        <p>Dynamic needs to verify your email before adding an authenticator to <strong>{client.user?.email}</strong>.</p>
        <p className="muted">This check only authorizes pairing. It does not sign a wallet request.</p>
        <button className="button primary" disabled={busy} onClick={() => void run(setup => setup.sendEmail())}>Send email code</button>
      </>}
      {(step.kind === 'scan' || (step.kind === 'email' && step.verification)) && <form
        key={step.kind === 'email' ? step.verification?.verificationUUID : step.kind} className="form-stack" onSubmit={verify}>
        {step.kind === 'scan' ? <>
          <p>Scan this QR code with your authenticator app, then enter its current six-digit code here.</p>
          <QRCodeCanvas value={step.uri} size={216} marginSize={4} title="Authenticator pairing code" className="wallet-pairing-code" />
        </> : <p>Use the code Dynamic sent to <strong>{client.user?.email}</strong> to continue pairing.</p>}
        <label>{step.kind === 'email' ? 'Code from your email' : 'Code from your authenticator app'}
          <input name="code" autoComplete="off" inputMode="numeric" required pattern="[0-9]{6}" maxLength={6} disabled={busy} />
        </label>
        <button className="button primary" disabled={busy}>{step.kind === 'email' ? 'Verify email and show QR code' : 'Verify pairing'}</button>
        {step.kind === 'email' && <button type="button" className="text-button" disabled={busy}
          onClick={() => void run(setup => setup.sendEmail())}>Resend email code</button>}
      </form>}
      {step.kind === 'other' && <p>This account has another verification method. Setup stopped without changing it.</p>}
      {step.kind === 'existing' && <p>An authenticator is already paired. Close this dialog and choose Connect to Miden.</p>}
      {step.kind === 'backup' && <>
        <p>Your authenticator is paired. Dynamic asks you to save your recovery codes in case you lose access to your phone.</p>
        <p className="muted">View them privately. Dynamic creates them if needed. Never send them in chat.</p>
        <button className="button secondary" disabled={busy} onClick={() => void run(setup => setup.viewCodes())}>View recovery codes</button>
      </>}
      {step.kind === 'codes' && <>
        <p>Save these single-use recovery codes somewhere private. They disappear when you close this dialog.</p>
        <ul className="backup-codes">{step.codes.map((code, index) => <li key={index}><code>{code}</code></li>)}</ul>
        <button className="button primary" disabled={busy} onClick={() => void run(setup => setup.saved())}>I saved my recovery codes</button>
      </>}
      {step.kind === 'done' && <p role="status">Your authenticator is paired. Close this dialog and choose Connect to Miden.</p>}
      {busy && step.kind !== 'checking' && <p role="status">Waiting for Dynamic. Closing this dialog won’t undo a submitted request.</p>}
      {error && <ErrorMessage>{error}</ErrorMessage>}
    </div>
  </Modal>;
}
