import { hexBytes } from '../hex.ts';
import type { MidenSession } from '../index.ts';
import { mainnetGenesis, type MidenNetworkName } from '../miden/deployment.ts';
import { isNetworkAddress } from '../miden/asset-metadata.ts';
import { addressHex } from '../miden/account-encoding.ts';

type Send<V extends 'public' | 'private'> = { to: string; faucetId: string; amount: bigint; visibility: V };
type SelectedAccount = Pick<MidenSession, 'address' | 'id' | 'network'>;

export function hasOnlyFields(value: unknown, allowed: readonly string[]): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).every(key => allowed.includes(key));
}

// Both send methods accept the standard P2ID envelope from Transaction.createSendTransaction.
function copySend<V extends 'public' | 'private'>(transaction: unknown, visibility: V, network: MidenNetworkName) {
  if (!hasOnlyFields(transaction, ['type', 'payload']) || transaction.type !== 'send') return;
  const p = transaction.payload;
  if (!hasOnlyFields(p, ['senderAddress', 'recipientAddress', 'faucetId', 'noteType', 'amount', 'recallBlocks'])) return;
  const { senderAddress, recipientAddress, faucetId, noteType, amount, recallBlocks } = p;
  if (!isNetworkAddress(senderAddress, network) || !isNetworkAddress(recipientAddress, network) || !isNetworkAddress(faucetId, network) ||
      noteType !== visibility || recallBlocks !== undefined || typeof amount !== 'number' || !Number.isSafeInteger(amount) || amount <= 0) return;
  return { type: 'send', payload: { senderAddress, recipientAddress, faucetId, noteType: visibility, amount, recallBlocks: undefined } } as const;
}

export function copyPublicPayment(transaction: unknown, network: MidenNetworkName = 'testnet') { return copySend(transaction, 'public', network); }
export function copyPrivatePayment(transaction: unknown, network: MidenNetworkName = 'testnet') { return copySend(transaction, 'private', network); }

function readSend<V extends 'public' | 'private'>(transaction: unknown, account: SelectedAccount, visibility: V): Send<V> | undefined {
  const network = account.network ?? 'testnet';
  const copy = copySend(transaction, visibility, network);
  if (!copy) return;
  const { senderAddress, recipientAddress, faucetId, amount } = copy.payload;
  if (senderAddress !== account.address && addressHex(senderAddress, network) !== account.id) return;
  return { to: recipientAddress.toLowerCase(), faucetId: faucetId.toLowerCase(), amount: BigInt(amount), visibility };
}

export function readDappPayment(transaction: unknown, account: SelectedAccount) {
  return readSend(transaction, account, 'public');
}
export function readDappPrivatePayment(transaction: unknown, account: SelectedAccount) {
  return readSend(transaction, account, 'private');
}

export function intentDomain(network: MidenNetworkName, intent: string) {
  return network === 'testnet' ? 'miden:testnet:' + intent : `miden:mainnet:${mainnetGenesis}:${intent}`;
}

/** The journal can recognize the original checkout without storing its amount or recipient. */
export function paymentFingerprint({ to, faucetId, amount }: Send<'public'>, network: MidenNetworkName = 'testnet'): Promise<string> {
  return requestFingerprint([intentDomain(network, 'p2id:public'), to, faucetId, amount.toString()]);
}

export async function requestFingerprint(identity: readonly string[]): Promise<string> {
  const input = new TextEncoder().encode(JSON.stringify(identity));
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', input));
  return hexBytes(digest);
}
