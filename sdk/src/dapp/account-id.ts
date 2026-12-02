import { bech32m, hex } from '@scure/base';
import { PaymentHostError } from './protocol.ts';

// A v0.17 testnet AccountId address is a Bech32m type byte followed by the 15-byte account ID.
export function accountIdHex(address: string): string {
  if (/^0x[0-9a-f]{30}$/i.test(address)) return address.toLowerCase();
  const { prefix, bytes } = bech32m.decodeToBytes(address);
  if (prefix !== 'mtst' || bytes.length !== 16 || bytes[0] !== 0xe8) throw new PaymentHostError('invalid_request');
  return '0x' + hex.encode(bytes.subarray(1));
}
