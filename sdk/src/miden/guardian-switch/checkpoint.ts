import { Account, TransactionSummary } from '@miden-sdk/miden-sdk';
import { base64, hex } from '@scure/base';
import { whileActive } from '../../lifetime.ts';
import { accountId } from '../address.ts';
import { PilotError } from '../errors.ts';
import { matchesSerializedBytes, withNativeHandles } from '../native-handles.ts';
import { serviceIdentity, snapshotNetwork, type NetworkProfile } from '../network.ts';
import { isBlock } from '../operation-recovery/handle.ts';
import { transactionIdFromDelta } from '../transactions/id.ts';
import { backupLimit, copyBackup, invalidBackup as invalid } from './input.ts';
import { validateNotes } from './notes.ts';
import type { GuardianIdentity, GuardianSwitchCheckpoint, GuardianSwitchOptions } from './types.ts';
import { checkSummary, requirePolicy } from './verify.ts';

export type Backup = {
  version: 1;
  network: NetworkProfile['network'];
  genesisCommitment: string;
  previous: GuardianIdentity;
  target: GuardianIdentity;
  accountId: string;
  feeFaucetId: string;
  nonce: number;
  account: string;
  summary: string;
  notes: string[];
};
export type SubmissionBackup = Backup & { result: string; txId: string; txExpiresAt: number };

const encoder = new TextEncoder();

// This checksum detects damage. Only the host's protected storage can authenticate the backup and prevent rollback.
async function checksum(body: string) {
  return hex.encode(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(body))));
}

export async function saveBackup(backup: Backup | SubmissionBackup, proposalId: string,
  save: GuardianSwitchOptions['saveCheckpoint'], signal: AbortSignal) {
  signal.throwIfAborted();
  const body = JSON.stringify(backup);
  if (body.length + 65 > backupLimit) throw new PilotError('The private Guardian backup is too large.');
  const bytes = encoder.encode(await checksum(body) + '\n' + body);
  const fields = { proposalId, bytes: copyBackup(bytes) };
  const checkpoint: GuardianSwitchCheckpoint = 'txId' in backup
    ? { ...fields, phase: 'before-submission', txId: backup.txId } : { ...fields, phase: 'before-signing' };
  const stored = await whileActive(signal, () => save(Object.freeze(checkpoint), signal));
  if (!(stored instanceof Uint8Array) || stored.length !== bytes.length || !bytes.every((byte, i) => byte === stored[i])) {
    throw new PilotError('The stored Guardian backup differs from the original. The next step was stopped.');
  }
}

export function guardianIdentity({ guardianUrl, guardianCommitment }: GuardianIdentity): GuardianIdentity {
  return Object.freeze({ guardianUrl, guardianCommitment });
}

export function selectTarget(source: NetworkProfile, target: GuardianIdentity) {
  const selected = snapshotNetwork({ ...source, ...guardianIdentity(target) });
  if (selected.guardianCommitment === source.guardianCommitment ||
      serviceIdentity(source.guardianUrl) === serviceIdentity(selected.guardianUrl)) {
    throw new PilotError('Select a different Guardian endpoint and signing key.');
  }
  return selected;
}

/** Never use a URL from a file for a network request. Compare against the host's explicit selection. */
export async function decodeBackup(bytes: Uint8Array, config: NetworkProfile, side: 'previous' | 'target') {
  try {
    const record = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    const body = record.slice(65);
    if (record[64] !== '\n' || record.slice(0, 64) !== await checksum(body)) throw invalid();
    const data = JSON.parse(body) as Backup | SubmissionBackup;
    const selected = data[side];
    if (data.version !== 1 || data.network !== config.network || data.genesisCommitment !== config.genesisCommitment ||
        typeof selected.guardianUrl !== 'string' || serviceIdentity(selected.guardianUrl) !== serviceIdentity(config.guardianUrl) ||
        selected.guardianCommitment !== config.guardianCommitment ||
        !Array.isArray(data.notes) || data.feeFaucetId !== accountId(config.tokenId, config.network) ||
        !Number.isSafeInteger(data.nonce) || data.nonce < 2) throw invalid();
    selectTarget(config, side === 'target' ? data.previous : data.target);
    validateNotes(data.notes);
    return withNativeHandles(own => {
      const before = base64.decode(data.account), summaryBytes = base64.decode(data.summary);
      const old = own(Account.deserialize(before));
      const summary = own(TransactionSummary.deserialize(summaryBytes));
      const owner = requirePolicy(old, data.accountId, data.previous.guardianCommitment, data.nonce - 1);
      const preState = own(old.to_commitment()).toHex();
      const { approvalExpiresAt, anchor, proposalId } = checkSummary(summary, data.accountId, data.target.guardianCommitment, data.feeFaucetId);
      if (!matchesSerializedBytes(old, before) || !matchesSerializedBytes(summary, summaryBytes) ||
          owner === data.target.guardianCommitment || owner === data.previous.guardianCommitment) throw invalid();
      const evidence = { owner, preState, anchor, approvalExpiresAt, proposalId };
      if (!('result' in data)) {
        if ('txId' in data || 'txExpiresAt' in data || side !== 'previous') throw invalid();
        return { ...evidence, data, phase: 'before-signing' as const };
      }
      const after = base64.decode(data.result), next = own(Account.deserialize(after));
      const postState = own(next.to_commitment()).toHex();
      if (!matchesSerializedBytes(next, after) || !isBlock(data.txExpiresAt) || data.txExpiresAt !== approvalExpiresAt ||
          owner !== requirePolicy(next, data.accountId, data.target.guardianCommitment, data.nonce) ||
          own(own(old.code()).commitment()).toHex() !== own(own(next.code()).commitment()).toHex() ||
          transactionIdFromDelta(data.nonce, preState, postState, summary) !== data.txId) throw invalid();
      return { ...evidence, data, postState, phase: 'before-submission' as const };
    });
  } catch { throw invalid(); }
}

export async function readBackup(bytes: Uint8Array, config: NetworkProfile) {
  const saved = await decodeBackup(bytes, config, 'target');
  if (saved.phase !== 'before-submission') throw invalid();
  return saved;
}
export type VerifiedBackup = Awaited<ReturnType<typeof readBackup>>;
