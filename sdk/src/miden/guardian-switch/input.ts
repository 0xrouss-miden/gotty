import { PilotError } from '../connection-errors.ts';
import type { GuardianSwitchRecovery } from './types.ts';

export const backupLimit = 64 * 1024 * 1024;
export const invalidBackup = () => new PilotError('Use the original private before-submission backup for this account, deployment and Guardian.');

export function copyBackup(input: Uint8Array) {
  if (!(input instanceof Uint8Array) || !input.length || input.byteLength > backupLimit) throw invalidBackup();
  return new Uint8Array(input);
}

export function captureRecovery(input?: GuardianSwitchRecovery): GuardianSwitchRecovery | undefined {
  if (input === undefined) return;
  if (!input || typeof input !== 'object') throw invalidBackup();
  const { checkpoint, restore, confirmRegistration } = input;
  if (restore === 'previous' && confirmRegistration === undefined) return { checkpoint: copyBackup(checkpoint), restore };
  if ((restore !== undefined && restore !== 'target') || typeof confirmRegistration !== 'function') throw new PilotError('Supply a Guardian registration confirmation.');
  return { checkpoint: copyBackup(checkpoint), confirmRegistration: confirmRegistration.bind(input) };
}
