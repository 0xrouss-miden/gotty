// All values, methods and outcomes here are synthetic. No Dynamic service is used.
const setup = window.setup = { registers: 0, verifies: 0, reads: 0, backups: 0, saved: 0, emails: 0, linked: false };

export class MfaInvalidOtpError extends Error {}
export class MfaRateLimitedError extends Error {}
export const TokenScope = { Credentiallink: 'credential:link', Walletsign: 'wallet:sign' };
export async function checkStepUpAuth({ scope }) {
  if (scope === TokenScope.Walletsign) return {
    isRequired: true, defaultCredentialId: setup.signingMethod ?? 'totp',
    credentials: ['totp', 'email', 'passkey'].map(format => ({ format, id: format })),
  };
  if (scope !== 'credential:link') throw new Error('Unexpected scope');
  if (setup.unconfirmed) return { isRequired: true, credentials: [] };
  return { isRequired: !!setup.emailRequired && !setup.linked, credentials: [{ format: 'email' }] };
}

export async function sendEmailOTP({ email, purpose }, client) {
  const expected = setup.signingMethod === 'email' ? TokenScope.Walletsign : TokenScope.Credentiallink;
  if (email !== client.user.email || purpose !== expected) throw new Error('Unexpected email verification');
  setup.emails++;
  if (setup.sendFailure) throw new Error('private fixture send');
  if (setup.delaySend) await new Promise(resolve => { setup.release = resolve; });
  return { verificationUUID: `fixture-${setup.emails}` };
}

export async function verifyOTP({ otpVerification, verificationToken, requestedScopes }) {
  if (otpVerification.verificationUUID !== `fixture-${setup.emails}`) throw new Error('Unexpected verification ID');
  if (setup.signingMethod === 'email') return verifySigning('email', requestedScopes, verificationToken);
  if (requestedScopes.length !== 1 || requestedScopes[0] !== 'credential:link' || verificationToken !== '000000') {
    throw new Error('private fixture email');
  }
  if (setup.delayEmail) await new Promise(resolve => { setup.release = resolve; });
  setup.linked = !setup.stillRequired;
}

export const isUserMissingMfaAuth = client => Boolean(client.user.needsMfa);
export const isDeviceRegistrationRequired = user => Boolean(user.deviceRequired);
export async function getMfaMethods(client) {
  setup.reads++;
  if (setup.delayInspection) await new Promise(resolve => { setup.release = resolve; });
  if (setup.switchUser) client.user = { ...client.user, id: 'replacement' };
  if (setup.switchSession) client.user = { ...client.user, sessionId: 'new-session' };
  if (setup.deviceRequired) client.user = { ...client.user, deviceRequired: true };
  if (setup.unavailable) throw new Error('private fixture response');
  return {
    devices: setup.paired ? [{ id: 'test-device', type: 'totp', verified: true }] : [],
    userHasVerifiedMfaMethods: !!(setup.paired || setup.other),
    passkeys: setup.other ? [{}] : [],
  };
}

export async function registerTotpMfaDevice() {
  setup.registers++;
  if (setup.emailRequired && !setup.linked) throw new Error('Missing credential verification');
  if (setup.registerFailure) throw new Error('private fixture registration');
  if (setup.delayRegistration) await new Promise(resolve => { setup.release = resolve; });
  return { id: 'test-device', type: 'totp', uri: 'otpauth://totp/fixture?secret=EXAMPLE', secret: 'EXAMPLE' };
}

async function verifySigning(method, scopes, code) {
  if (method !== (setup.signingMethod ?? 'totp') || scopes?.length !== 1 || scopes[0] !== TokenScope.Walletsign ||
      code !== window.signing.expectedCode) throw new Error('Unexpected signing verification');
  delete window.signing.expectedCode;
  if (setup.delaySigning) await new Promise(resolve => { setup.releaseSigning = resolve; });
  setup.verifiedArc = true;
}

export async function authenticatePasskeyMFA(params, client) {
  if (params.requestedScopes) return verifySigning('passkey', params.requestedScopes, '');
  if (!client.user.needsMfa || Object.keys(params).length || !setup.other || window.signing.expectedCode !== '') {
    throw new Error('Unexpected passkey request');
  }
  delete window.signing.expectedCode;
  setup.passkeyUsed = true;
  client.user = { ...client.user, needsMfa: false };
  return { user: client.user };
}

export async function authenticateTotpMfaDevice(params, client) {
  setup.verifies++;
  if (params.requestedScopes) return verifySigning('totp', params.requestedScopes, params.code);
  if (Object.keys(params).sort().join() !== 'code,deviceId' || params.deviceId !== 'test-device') {
    throw new Error('Unexpected scopes or device');
  }
  if (setup.rateLimited) throw new MfaRateLimitedError('private fixture rate limit');
  if (client.user.needsMfa && setup.paired) {
    if (params.code !== window.signing.expectedCode) throw new Error('Unexpected sign-in input');
    delete window.signing.expectedCode;
    if (setup.invalid) throw new MfaInvalidOtpError('private fixture verification');
    if (setup.delayLogin) await new Promise(resolve => { setup.release = resolve; });
    client.user = { ...client.user, needsMfa: !!setup.stillRequired };
    return { user: client.user };
  }
  if (params.code !== '000000') throw new MfaInvalidOtpError('private fixture verification');
  setup.paired = true;
  setup.pending = true;
  if (setup.lostResponse) throw new Error('private fixture response');
  return {};
}

export const isPendingRecoveryCodesAcknowledgment = () => !!setup.pending;
export async function getMfaRecoveryCodes() {
  setup.backups++;
  return { count: 2, recoveryCodes: ['synthetic-one', 'synthetic-two'] };
}
export async function acknowledgeRecoveryCodes() {
  setup.saved++;
  setup.pending = false;
}
