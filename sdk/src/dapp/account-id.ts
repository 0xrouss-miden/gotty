import { bech32m, hex } from '@scure/base';
import { PaymentHostError } from './protocol.ts';

/** Normalize a 15-byte hex ID or its Miden testnet AccountId address for comparison and storage. */
export function accountIdHex(address: string): string {
  if (typeof address !== 'string') throw new PaymentHostError('invalid_request');
  if (/^0x[0-9a-f]{30}$/i.test(address)) return address.toLowerCase();
  // The address carries a type byte and the 15-byte ID under the mtst prefix.
  const decoded = address.length === 37 && bech32m.decodeUnsafe(address);
  const bytes = decoded && decoded.prefix === 'mtst' && bech32m.fromWordsUnsafe(decoded.words);
  if (!bytes || bytes.length !== 16 || bytes[0] !== 0xe8) throw new PaymentHostError('invalid_request');
  return '0x' + hex.encode(bytes.subarray(1));
}
