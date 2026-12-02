import type { MidenSession } from '../index.ts';

type PublicSend = { to: string; faucetId: string; amount: bigint; visibility: 'public' };

function fields(value: unknown, allowed: readonly string[]): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).every(key => allowed.includes(key));
}

function address(value: unknown): value is string {
  return typeof value === 'string' && (/^0x[0-9a-f]{30}$/i.test(value) || /^mtst1[0-9a-z]{6,100}$/.test(value));
}

/** Decode the structured clone of Miden 0.17.8's Transaction.createSendTransaction. */
export function readDappPayment(transaction: unknown, account: Pick<MidenSession, 'address' | 'id'>): PublicSend | undefined {
  if (!fields(transaction, ['type', 'payload']) || transaction.type !== 'send') return;
  const p = transaction.payload;
  if (!fields(p, ['senderAddress', 'recipientAddress', 'faucetId', 'noteType', 'amount', 'recallBlocks']) ||
      !address(p.senderAddress) || (p.senderAddress !== account.address && p.senderAddress.toLowerCase() !== account.id) ||
      !address(p.recipientAddress) || !address(p.faucetId) || p.noteType !== 'public' || p.recallBlocks !== undefined ||
      typeof p.amount !== 'number' || !Number.isSafeInteger(p.amount) || p.amount <= 0) return;
  return { to: p.recipientAddress.toLowerCase(), faucetId: p.faucetId.toLowerCase(), amount: BigInt(p.amount), visibility: 'public' };
}

/** The journal can recognize the original checkout without storing its amount or recipient. */
export async function paymentFingerprint({ to, faucetId, amount }: PublicSend): Promise<string> {
  const input = new TextEncoder().encode(JSON.stringify(['miden:testnet:p2id:public', to, faucetId, amount.toString()]));
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', input));
  return Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
}
