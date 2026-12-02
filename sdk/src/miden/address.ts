import { AccountId, Address } from '@miden-sdk/miden-sdk';
import { PilotError } from './errors.ts';

/** Canonical Miden testnet account identity for both hex IDs and routable addresses. */
export function accountId(input: string): string {
  let address: Address | undefined;
  let id: AccountId | undefined;
  try {
    if (/^0x[0-9a-f]{30}$/i.test(input)) id = AccountId.fromHex(input.toLowerCase());
    else {
      if (!input.toLowerCase().startsWith('mtst1')) throw new Error('Expected testnet address');
      address = Address.fromBech32(input);
      id = address.accountId();
    }
    return id.toString();
  } catch {
    throw new PilotError('Enter a valid Miden Testnet address.');
  } finally { id?.free?.(); address?.free?.(); }
}
