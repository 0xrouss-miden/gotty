import type { MidenSession } from '../index.ts';
import { isBasicWalletIssuer } from './account-encoding.ts';

type Send<V extends 'public' | 'private'> = { to: string; faucetId: string; amount: bigint; visibility: V };
type SelectedAccount = Pick<MidenSession, 'address' | 'id'>;

export function hasOnlyFields(value: unknown, allowed: readonly string[]): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).every(key => allowed.includes(key));
}

export function isMidenAddressText(value: unknown): value is string {
  return typeof value === 'string' && (/^0x[0-9a-f]{30}$/i.test(value) || /^mtst1[0-9a-z]{6,100}$/.test(value));
}

export function isFaucetIdText(value: unknown): value is string {
  return isMidenAddressText(value) || isBasicWalletIssuer(value);
}

// Both send methods accept the standard P2ID envelope from Transaction.createSendTransaction.
function copySend<V extends 'public' | 'private'>(transaction: unknown, visibility: V) {
  if (!hasOnlyFields(transaction, ['type', 'payload']) || transaction.type !== 'send') return;
  const p = transaction.payload;
  if (!hasOnlyFields(p, ['senderAddress', 'recipientAddress', 'faucetId', 'noteType', 'amount', 'recallBlocks'])) return;
  const { senderAddress, recipientAddress, faucetId, noteType, amount, recallBlocks } = p;
  if (!isMidenAddressText(senderAddress) || !isMidenAddressText(recipientAddress) || !isFaucetIdText(faucetId) ||
      noteType !== visibility || recallBlocks !== undefined || typeof amount !== 'number' || !Number.isSafeInteger(amount) || amount <= 0) return;
  return { type: 'send', payload: { senderAddress, recipientAddress, faucetId, noteType: visibility, amount, recallBlocks: undefined } } as const;
}

export function copyPublicPayment(transaction: unknown) { return copySend(transaction, 'public'); }
export function copyPrivatePayment(transaction: unknown) { return copySend(transaction, 'private'); }

function readSend<V extends 'public' | 'private'>(transaction: unknown, account: SelectedAccount, visibility: V): Send<V> | undefined {
  const copy = copySend(transaction, visibility);
  if (!copy) return;
  const { senderAddress, recipientAddress, faucetId, amount } = copy.payload;
  if (senderAddress !== account.address && senderAddress.toLowerCase() !== account.id) return;
  return { to: recipientAddress.toLowerCase(), faucetId: faucetId.toLowerCase(), amount: BigInt(amount), visibility };
}

export function readDappPayment(transaction: unknown, account: SelectedAccount) {
  return readSend(transaction, account, 'public');
}
export function readDappPrivatePayment(transaction: unknown, account: SelectedAccount) {
  return readSend(transaction, account, 'private');
}

/** The journal can recognize the original checkout without storing its amount or recipient. */
export function paymentFingerprint({ to, faucetId, amount }: Send<'public'>): Promise<string> {
  return requestFingerprint(['miden:testnet:p2id:public', to, faucetId, amount.toString()]);
}

export async function requestFingerprint(identity: readonly string[]): Promise<string> {
  const input = new TextEncoder().encode(JSON.stringify(identity));
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', input));
  return Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
}
