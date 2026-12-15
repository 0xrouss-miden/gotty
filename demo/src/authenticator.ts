import {
  acknowledgeRecoveryCodes, authenticateTotpMfaDevice, checkStepUpAuth, getMfaMethods, getMfaRecoveryCodes,
  isPendingRecoveryCodesAcknowledgment, MfaInvalidOtpError, MfaRateLimitedError, refreshUser,
  registerTotpMfaDevice, sendEmailOTP, TokenScope, verifyOTP, type DynamicClient,
} from '@dynamic-labs-sdk/client';
import { requireDynamicUser } from '@gotty/miden/dynamic';

export function supportsAuthenticator(client: DynamicClient) {
  const settings = client.projectSettings;
  const mfa = settings?.security?.mfa;
  return settings?.environmentName === 'sandbox' && mfa?.enabled &&
    mfa.methods?.some(method => method.type === 'totp' && method.enabled);
}

type EmailCheck = Awaited<ReturnType<typeof sendEmailOTP>>;
export type PairingStep =
  | { kind: 'checking' | 'ready' | 'existing' | 'other' | 'backup' | 'done' | 'stopped' }
  | { kind: 'email'; verification?: EmailCheck }
  | { kind: 'scan'; id: string; uri: string }
  | { kind: 'codes'; codes: string[] };

// Only fixed guidance may cross the UI boundary. Never print a provider response or pairing material.
export class PairingError extends Error {
  constructor(message: string, readonly retry = false) { super(message); }
}

function codeError(error: unknown, fallback: string) {
  if (error instanceof MfaRateLimitedError) return new PairingError('Too many verification attempts. Wait before trying again.', true);
  if (error instanceof MfaInvalidOtpError) return new PairingError('Dynamic could not verify the code. Check the current code and try again.', true);
  return new PairingError(fallback, true);
}

// Scope this workflow to the original account and the lifetime of a single dialog.
export function authenticatorSetup(client: DynamicClient, userId: string, signal: AbortSignal) {
  function check() {
    signal.throwIfAborted();
    const user = requireDynamicUser(client, userId);
    if (!supportsAuthenticator(client) || !user.email) throw new PairingError('Setup requires an email account in a supported Dynamic sandbox.');
    return user.email;
  }

  async function request<T>(action: () => Promise<T>, guidance: string) {
    check();
    let result: T;
    try { result = await action(); }
    catch { throw new PairingError(guidance); }
    check();
    return result;
  }

  async function inspect(deviceId?: string): Promise<PairingStep> {
    // Dynamic 1.53 requests verifiedOnly here. A failed code leaves the pending QR available for retry.
    const methods = await request(() => getMfaMethods(client),
      'Dynamic could not check your verification methods. Reopen setup to check the account before trying again.');
    const paired = methods.devices.find(device => device.type === 'totp' && device.verified === true);
    if (paired && methods.userHasVerifiedMfaMethods) {
      await request(() => refreshUser(client), 'An authenticator is linked. Reopen setup to check whether Dynamic requires recovery codes.');
      if (isPendingRecoveryCodesAcknowledgment(client)) return { kind: 'backup' };
      return { kind: deviceId && paired.id === deviceId ? 'done' : 'existing' };
    }
    if (methods.userHasVerifiedMfaMethods !== false || methods.devices.length || methods.passkeys.length) return { kind: 'other' };
    return { kind: 'ready' };
  }

  // Credential linking is separate from wallet signing. Only request the scope for this operation.
  const scope = TokenScope.Credentiallink;
  async function register(): Promise<PairingStep> {
    const current = await inspect();
    if (current.kind !== 'ready') return current;
    const challenge = await request(() => checkStepUpAuth({ scope }, client), 'Dynamic could not check the verification method needed for pairing.');
    if (challenge.isRequired) {
      if (challenge.credentials.some(credential => credential.format === 'email')) return { kind: 'email' };
      throw new PairingError('Dynamic did not offer a supported verification method for pairing. Check your sign-in before trying again.');
    }
    const { id, uri, type } = await request(() => registerTotpMfaDevice(client),
      'Dynamic could not issue the pairing QR code. Reopen setup to check this account before requesting another.');
    if (!id || type !== 'totp' || !uri?.startsWith('otpauth://totp/')) {
      throw new PairingError('Dynamic returned incomplete pairing details. No QR code was displayed.');
    }
    return { kind: 'scan', id, uri };
  }

  async function sendEmail(): Promise<PairingStep> {
    const email = check();
    try {
      const verification = await sendEmailOTP({ email, purpose: scope }, client);
      check();
      return { kind: 'email', verification };
    } catch (failure) {
      check();
      throw codeError(failure, 'Dynamic could not send the email code. Wait before trying again.');
    }
  }

  async function verifyEmail(otpVerification: EmailCheck, code: string): Promise<PairingStep> {
    check();
    try { await verifyOTP({ otpVerification, verificationToken: code, requestedScopes: [scope] }, client); }
    catch (failure) {
      check();
      throw codeError(failure, 'Dynamic could not verify the email code. Check it or request a new one.');
    }
    // Another tab may have finished pairing. Recheck both the account and Dynamic's requirements.
    const next = await register();
    if (next.kind === 'email') throw new PairingError('Dynamic still requires email verification. Reopen setup to check the account.');
    return next;
  }

  async function verifyDevice(deviceId: string, code: string): Promise<PairingStep> {
    check();
    try { await authenticateTotpMfaDevice({ deviceId, code }, client); }
    catch (failure) {
      // A lost response can still leave a paired device. Never register another on retry.
      const current = await inspect(deviceId);
      if (current.kind !== 'ready') return current;
      throw codeError(failure, 'Dynamic could not verify your authenticator. Check the current code and try again.');
    }
    const verified = await inspect(deviceId);
    if (verified.kind === 'ready') throw new PairingError('Dynamic accepted the code but has not confirmed the authenticator yet. Reopen setup to check.');
    return verified;
  }

  async function viewCodes(): Promise<PairingStep> {
    check();
    if (!isPendingRecoveryCodesAcknowledgment(client)) return { kind: 'done' };
    const { recoveryCodes } = await request(() => getMfaRecoveryCodes(client),
      'Your authenticator is paired. Dynamic could not load recovery codes. Reopen setup to check again.');
    if (!recoveryCodes.length) throw new PairingError('Dynamic returned no recovery codes. Reopen setup to check again.');
    return { kind: 'codes', codes: recoveryCodes };
  }

  async function saved(): Promise<PairingStep> {
    check();
    const guidance = 'Dynamic could not confirm that you saved your recovery codes. Keep your saved copy and reopen setup to check.';
    if (isPendingRecoveryCodesAcknowledgment(client)) await request(() => acknowledgeRecoveryCodes(client), guidance);
    if (isPendingRecoveryCodesAcknowledgment(client)) throw new PairingError(guidance);
    return { kind: 'done' };
  }

  return { check, inspect, register, sendEmail, verifyEmail, verifyDevice, viewCodes, saved };
}
