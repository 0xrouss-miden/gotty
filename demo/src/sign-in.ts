import {
  authenticatePasskeyMFA, authenticateTotpMfaDevice, getMfaMethods, isPendingRecoveryCodesAcknowledgment,
  isDeviceRegistrationRequired, isUserMissingMfaAuth, type DynamicClient,
} from '@dynamic-labs-sdk/client';
import { PilotError } from '@gotty/miden';
import { requireDynamicUser, type StepUpChallenge } from '@gotty/miden/dynamic';

// Dynamic can require another factor at login even when enrollment is optional.
// Neither login method requests a wallet scope or registers a new credential.
export async function signInChallenge(client: DynamicClient, userId: string, signal: AbortSignal): Promise<StepUpChallenge> {
  const sessionId = client.user?.sessionId;
  function checkSession() {
    signal.throwIfAborted();
    const user = requireDynamicUser(client, userId);
    if (user.sessionId !== sessionId || !isUserMissingMfaAuth(client)) {
      throw new PilotError('Your sign-in changed. Check your account before verifying again.');
    }
  }

  checkSession();
  const methods = await getMfaMethods(client);
  checkSession();
  const devices = methods.devices.filter(device => device.type === 'totp' && device.verified && device.id);
  const deviceId = (devices.find(device => device._default) ?? devices[0])?.id;
  if (methods.userHasVerifiedMfaMethods && deviceId) {
    return { method: 'totp', async verify(code) {
      checkSession();
      await authenticateTotpMfaDevice({ code, deviceId }, client);
    } };
  }
  if (methods.userHasVerifiedMfaMethods && methods.passkeys.length) {
    return { method: 'passkey', async verify() {
      checkSession();
      await authenticatePasskeyMFA({}, client);
    } };
  }
  throw new PilotError('Dynamic requires a verified sign-in method. Check your verification methods before connecting.');
}

export function requireWalletAccess(client: DynamicClient, userId: string) {
  // The refreshed profile can require a device check before React renders the device screen.
  if (client.user?.id === userId && isDeviceRegistrationRequired(client.user)) {
    throw new PilotError('Verify this device using the link in your Dynamic email.');
  }
  const user = requireDynamicUser(client, userId);
  if (isUserMissingMfaAuth(client)) throw new PilotError('Dynamic still requires sign-in verification. Choose Verify sign-in to continue.');
  if (isPendingRecoveryCodesAcknowledgment(client)) {
    throw new PilotError('Save and confirm your recovery codes privately in Dynamic before connecting. If available, open Set up authenticator to continue.');
  }
  if (user.missingFields?.length) throw new PilotError('Complete the required profile information in Dynamic before connecting.');
}
