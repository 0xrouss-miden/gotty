// All values, methods and outcomes here are synthetic. No Dynamic service is used.
const setup = window.setup = { registers: 0, verifies: 0, reads: 0, backups: 0, saved: 0 };

export const refreshUser = async client => client.user;

export async function getMfaMethods(client) {
  setup.reads++;
  if (setup.delayInspection) await new Promise(resolve => { setup.release = resolve; });
  if (setup.switchUser) client.user = { ...client.user, id: 'replacement' };
  if (setup.unavailable) throw new Error('private fixture response');
  return {
    devices: setup.paired ? [{ id: 'test-device', type: 'totp', verified: true }] : [],
    userHasVerifiedMfaMethods: !!(setup.paired || setup.other),
    passkeys: setup.other ? [{}] : [],
  };
}

export async function registerTotpMfaDevice() {
  setup.registers++;
  if (setup.delayRegistration) await new Promise(resolve => { setup.release = resolve; });
  return { id: 'test-device', type: 'totp', uri: 'otpauth://totp/fixture?secret=EXAMPLE', secret: 'EXAMPLE' };
}

export async function authenticateTotpMfaDevice(params) {
  setup.verifies++;
  if (Object.keys(params).sort().join() !== 'code,deviceId' || params.deviceId !== 'test-device') {
    throw new Error('Unexpected scopes or device');
  }
  if (params.code !== '000000') throw new Error('private fixture verification');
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
