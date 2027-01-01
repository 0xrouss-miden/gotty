import type { MidenNetworkName } from '../miden/deployment.ts';
import { isNetworkAddress } from '../miden/asset-metadata.ts';
import { hasOnlyFields } from './payment.ts';

const maxNoteBytes = 64 * 1024;
const maxBase64Length = 4 * Math.ceil(maxNoteBytes / 3);

export function isNoteFile(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > maxBase64Length || value.length % 4 !== 0) return false;
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0;
  if (value.length / 4 * 3 - padding > maxNoteBytes) return false;
  try { return btoa(atob(value)) === value; }
  catch { return false; }
}

/** Project the official single-asset consume envelope before disclosing its note to the granted host. */
export function copyPrivateConsume(transaction: unknown, network: MidenNetworkName = 'testnet') {
  if (!hasOnlyFields(transaction, ['type', 'payload']) || transaction.type !== 'consume') return;
  const p = transaction.payload;
  if (!hasOnlyFields(p, ['faucetId', 'noteId', 'noteType', 'amount', 'noteBytes'])) return;
  const { faucetId, noteId, noteType, amount, noteBytes } = p;
  if (!isNetworkAddress(faucetId, network) || typeof noteId !== 'string' || !/^0x[0-9a-f]{64}$/i.test(noteId) ||
      noteType !== 'private' || typeof amount !== 'number' || !Number.isSafeInteger(amount) || amount <= 0 || !isNoteFile(noteBytes)) return;
  return { type: 'consume', payload: { faucetId, noteId: noteId.toLowerCase(), noteType, amount, noteBytes } } as const;
}
export { copyPrivateConsume as copyPrivateSwap };
