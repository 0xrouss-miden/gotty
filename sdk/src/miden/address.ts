import { AccountId, Address, NetworkId } from '@miden-sdk/miden-sdk';
import { withNativeHandles } from './native-handles.ts';
import { PilotError } from './errors.ts';

/** Miden 0.19.0 marks parse failures with a Rust context. Preserve unexpected errors from the binding. */
export function isMidenDecodeError(error: unknown, ...contexts: string[]): boolean {
  if (typeof error !== 'string' && (!(error instanceof Error) || error.constructor !== Error)) return false;
  const message = typeof error === 'string' ? error : error.message;
  return contexts.some(context => message.startsWith(context + ':'));
}

/** Canonical Miden testnet account identity for both hex IDs and routable addresses. */
export function accountId(input: string): string {
  const hex = typeof input === 'string' && /^0x[0-9a-f]{30}$/i.test(input);
  if (!hex && (typeof input !== 'string' || !input.toLowerCase().startsWith('mtst1'))) {
    throw new PilotError('Enter a valid Miden Testnet address.');
  }
  let address: Address | undefined;
  let id: AccountId | undefined;
  try {
    if (hex) id = AccountId.fromHex(input.toLowerCase());
    else {
      address = Address.fromBech32(input);
      id = address.accountId();
    }
    return id.toString();
  } catch (error) {
    if (!isMidenDecodeError(error, 'error instantiating AccountId from hex', 'could not convert bech32 into an address')) throw error;
    throw new PilotError('Enter a valid Miden Testnet address.');
  } finally { id?.free?.(); address?.free?.(); }
}

export function testnetAddress(id: string): string {
  return withNativeHandles(own => own(Address.fromAccountId(own(AccountId.fromHex(id)))).toBech32(NetworkId.testnet()));
}

export function canonicalWord(hex: string): string {
  return `0x${hex.replace(/^0x/i, '').toLowerCase().padStart(64, '0')}`;
}
