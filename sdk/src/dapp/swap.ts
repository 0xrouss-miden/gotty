import { hasOnlyFields, isMidenAddressText } from './payment.ts';

const maxOfferBytes = 64 * 1024;
const maxBase64Length = 4 * Math.ceil(maxOfferBytes / 3);

function isOfferFile(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > maxBase64Length || value.length % 4 !== 0) return false;
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0;
  if (value.length / 4 * 3 - padding > maxOfferBytes) return false;
  try { return btoa(atob(value)) === value; }
  catch { return false; }
}

/** Project the official consume envelope for a single private offer after capability negotiation. */
export function copyPrivateSwap(transaction: unknown) {
  if (!hasOnlyFields(transaction, ['type', 'payload']) || transaction.type !== 'consume') return;
  const p = transaction.payload;
  if (!hasOnlyFields(p, ['faucetId', 'noteId', 'noteType', 'amount', 'noteBytes'])) return;
  const { faucetId, noteId, noteType, amount, noteBytes } = p;
  if (!isMidenAddressText(faucetId) || typeof noteId !== 'string' || !/^0x[0-9a-f]{64}$/i.test(noteId) ||
      noteType !== 'private' || typeof amount !== 'number' || !Number.isSafeInteger(amount) || amount <= 0 || !isOfferFile(noteBytes)) return;
  return { type: 'consume', payload: { faucetId, noteId: noteId.toLowerCase(), noteType, amount, noteBytes } } as const;
}
