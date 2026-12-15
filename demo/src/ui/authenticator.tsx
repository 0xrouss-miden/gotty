import { useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import {
  acknowledgeRecoveryCodes, authenticateTotpMfaDevice, getMfaMethods, getMfaRecoveryCodes,
  isPendingRecoveryCodesAcknowledgment, refreshUser, registerTotpMfaDevice, type DynamicClient,
} from '@dynamic-labs-sdk/client';
import { requireDynamicUser } from '@gotty/miden/dynamic';
import { QRCodeCanvas } from 'qrcode.react';
import { describeError, ErrorMessage, Modal } from './shared.tsx';

export function supportsAuthenticator(client: DynamicClient) {
  const settings = client.projectSettings;
  const mfa = settings?.security?.mfa;
  return settings?.environmentName === 'sandbox' && mfa?.enabled &&
    mfa.methods?.some(method => method.type === 'totp' && method.enabled);
}

type Step =
  | { kind: 'checking' | 'ready' | 'existing' | 'other' | 'backup' | 'done' | 'stopped' }
  | { kind: 'scan'; id: string; uri: string }
  | { kind: 'codes'; codes: string[] };

// This dialog only pairs a first authenticator. No wallet scope, replacement or recovery-code rotation.
export function AuthenticatorSetup({ client, userId, busy, setBusy, close }: {
  client: DynamicClient; userId: string; busy: boolean; setBusy: (value: boolean) => void; close: () => void;
}) {
  const [step, setStep] = useState<Step>({ kind: 'checking' });
  const [error, setError] = useState('');
  const lifetime = useRef<AbortController | null>(null);
  const pending = useRef(false);

  function check(signal: AbortSignal) {
    signal.throwIfAborted();
    requireDynamicUser(client, userId);
    if (!supportsAuthenticator(client)) throw new Error('Setup unavailable');
  }

  async function inspect(signal: AbortSignal, deviceId?: string): Promise<Step> {
    check(signal);
    // Dynamic 1.53 requests verifiedOnly here. A failed code leaves the pending QR available for retry.
    const methods = await getMfaMethods(client);
    check(signal);
    const paired = methods.devices.find(device => device.type === 'totp' && device.verified === true);
    if (paired && methods.userHasVerifiedMfaMethods) {
      // A verification response may have been lost. Check for pending backup instructions on the server.
      await refreshUser(client);
      check(signal);
      if (isPendingRecoveryCodesAcknowledgment(client)) return { kind: 'backup' };
      return { kind: deviceId && paired.id === deviceId ? 'done' : 'existing' };
    }
    if (methods.userHasVerifiedMfaMethods !== false || methods.devices.length || methods.passkeys.length) return { kind: 'other' };
    return { kind: 'ready' };
  }

  useLayoutEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    void inspect(controller.signal).then(next => {
      if (!controller.signal.aborted) setStep(next);
    }).catch(() => {
      if (controller.signal.aborted) return;
      setStep({ kind: 'stopped' });
      setError('Dynamic could not check your verification methods. Close setup and try again later.');
    });
    return () => controller.abort();
  }, [client, userId]);

  async function run(action: (signal: AbortSignal) => Promise<Step>) {
    const signal = lifetime.current?.signal;
    if (!signal || busy || pending.current) return;
    pending.current = true;
    setBusy(true);
    setError('');
    try {
      check(signal);
      const next = await action(signal);
      check(signal);
      setStep(next);
    } catch {
      if (signal.aborted) return;
      setStep({ kind: 'stopped' });
      setError('Dynamic could not confirm this step. Close and reopen setup to check the account before trying again.');
    } finally {
      pending.current = false;
      // Closing clears the QR immediately. The session stays busy until Dynamic settles.
      setBusy(false);
    }
  }

  async function register(signal: AbortSignal): Promise<Step> {
    // Another tab may have finished pairing while this dialog was open.
    const current = await inspect(signal);
    check(signal);
    if (current.kind !== 'ready') return current;
    const { id, uri, type } = await registerTotpMfaDevice(client);
    check(signal);
    if (!id || type !== 'totp' || !uri.startsWith('otpauth://totp/')) throw new Error('Invalid pairing response');
    return { kind: 'scan', id, uri };
  }

  function verify(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (step.kind !== 'scan') return;
    const code = new FormData(event.currentTarget).get('code');
    event.currentTarget.reset();
    if (typeof code !== 'string' || !/^\d{6}$/.test(code)) return;
    void run(async signal => {
      try {
        await authenticateTotpMfaDevice({ deviceId: step.id, code }, client);
      } catch (failure) {
        // A lost response can still leave a paired device. Never register another on retry.
        const current = await inspect(signal, step.id);
        if (current.kind !== 'ready') return current;
        setError(describeError(failure, 'Dynamic could not complete verification. Check the current code and try again.'));
        return step;
      }
      const verified = await inspect(signal, step.id);
      if (verified.kind === 'ready') throw new Error('Pairing unconfirmed');
      return verified;
    });
  }

  async function viewCodes(signal: AbortSignal): Promise<Step> {
    if (!isPendingRecoveryCodesAcknowledgment(client)) return { kind: 'done' };
    const { recoveryCodes } = await getMfaRecoveryCodes(client);
    check(signal);
    if (!recoveryCodes.length) throw new Error('Recovery codes unavailable');
    return { kind: 'codes', codes: recoveryCodes };
  }

  async function saved(signal: AbortSignal): Promise<Step> {
    if (isPendingRecoveryCodesAcknowledgment(client)) await acknowledgeRecoveryCodes(client);
    check(signal);
    if (isPendingRecoveryCodesAcknowledgment(client)) throw new Error('Acknowledgment unconfirmed');
    return { kind: 'done' };
  }

  return <Modal title="Set up authenticator" onClose={close}>
    <div className="form-stack authenticator">
      {step.kind === 'checking' && <p role="status">Checking your Dynamic account…</p>}
      {step.kind === 'ready' && <>
        <p>Add an authenticator to the Dynamic sandbox account for <strong>{client.user?.email}</strong>. You may need it for future sign-ins and wallet signatures.</p>
        <p className="muted">Have your phone ready. Keep the QR code private and stop screen sharing before continuing.</p>
        <button className="button primary" disabled={busy} onClick={() => void run(register)}>Show pairing QR code</button>
      </>}
      {step.kind === 'scan' && <form className="form-stack" onSubmit={verify}>
        <p>Scan this QR code with your authenticator app, then enter its current six-digit code here.</p>
        <QRCodeCanvas value={step.uri} size={216} marginSize={4} title="Authenticator pairing code" className="wallet-pairing-code" />
        <label>Code from your authenticator app
          <input name="code" autoComplete="off" inputMode="numeric" required pattern="[0-9]{6}" maxLength={6} disabled={busy} />
        </label>
        <button className="button primary" disabled={busy}>Verify pairing</button>
      </form>}
      {step.kind === 'other' && <p>This account has another verification method. Setup stopped without changing it.</p>}
      {step.kind === 'existing' && <p>An authenticator is already paired. Close this dialog and choose Connect to Miden.</p>}
      {step.kind === 'backup' && <>
        <p>Your authenticator is paired. Dynamic asks you to save your recovery codes in case you lose access to your phone.</p>
        <p className="muted">View them privately. Dynamic creates them if needed. Never send them in chat.</p>
        <button className="button secondary" disabled={busy} onClick={() => void run(viewCodes)}>View recovery codes</button>
      </>}
      {step.kind === 'codes' && <>
        <p>Save these single-use recovery codes somewhere private. They disappear when you close this dialog.</p>
        <ul className="backup-codes">{step.codes.map((code, index) => <li key={index}><code>{code}</code></li>)}</ul>
        <button className="button primary" disabled={busy} onClick={() => void run(saved)}>I saved my recovery codes</button>
      </>}
      {step.kind === 'done' && <p role="status">Your authenticator is paired. Close this dialog and choose Connect to Miden.</p>}
      {busy && <p role="status">Waiting for Dynamic. Closing this dialog won’t undo a submitted request.</p>}
      {error && <ErrorMessage>{error}</ErrorMessage>}
    </div>
  </Modal>;
}
