import type { MidenSession } from '../index.ts';

type PublicSend = { to: string; faucetId: string; amount: bigint; visibility: 'public' };

export function hasOnlyFields(value: unknown, allowed: readonly string[]): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).every(key => allowed.includes(key));
}

export function isMidenAddressText(value: unknown): value is string {
  return typeof value === 'string' && (/^0x[0-9a-f]{30}$/i.test(value) || /^mtst1[0-9a-z]{6,100}$/.test(value));
}

/** Project only the public fields of Miden 0.17.8's Transaction.createSendTransaction onto the wire. */
export function copyPublicPayment(transaction: unknown) {
  if (!hasOnlyFields(transaction, ['type', 'payload']) || transaction.type !== 'send') return;
  const p = transaction.payload;
  if (!hasOnlyFields(p, ['senderAddress', 'recipientAddress', 'faucetId', 'noteType', 'amount', 'recallBlocks'])) return;
  const { senderAddress, recipientAddress, faucetId, noteType, amount, recallBlocks } = p;
  if (!isMidenAddressText(senderAddress) || !isMidenAddressText(recipientAddress) || !isMidenAddressText(faucetId) ||
      noteType !== 'public' || recallBlocks !== undefined || typeof amount !== 'number' || !Number.isSafeInteger(amount) || amount <= 0) return;
  return { type: 'send', payload: { senderAddress, recipientAddress, faucetId, noteType, amount, recallBlocks: undefined } } as const;
}

export function readDappPayment(transaction: unknown, account: Pick<MidenSession, 'address' | 'id'>): PublicSend | undefined {
  const copy = copyPublicPayment(transaction);
  if (!copy) return;
  const { senderAddress, recipientAddress, faucetId, amount } = copy.payload;
  if (senderAddress !== account.address && senderAddress.toLowerCase() !== account.id) return;
  return { to: recipientAddress.toLowerCase(), faucetId: faucetId.toLowerCase(), amount: BigInt(amount), visibility: 'public' };
}

/** The journal can recognize the original checkout without storing its amount or recipient. */
export function paymentFingerprint({ to, faucetId, amount }: PublicSend): Promise<string> {
  return requestFingerprint(['miden:testnet:p2id:public', to, faucetId, amount.toString()]);
}

export async function requestFingerprint(identity: readonly string[]): Promise<string> {
  const input = new TextEncoder().encode(JSON.stringify(identity));
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', input));
  return Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
}
