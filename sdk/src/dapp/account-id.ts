import { testnetAccountHex } from './account-encoding.ts';
import { PaymentHostError } from './protocol.ts';

/** Normalize a 15-byte hex ID or its Miden testnet (optionally BasicWallet) address. */
export function accountIdHex(address: string): string {
  if (typeof address !== 'string') throw new PaymentHostError('invalid_request');
  if (/^0x[0-9a-f]{30}$/i.test(address)) return address.toLowerCase();
  const id = testnetAccountHex(address);
  if (id) return id;
  throw new PaymentHostError('invalid_request');
}
