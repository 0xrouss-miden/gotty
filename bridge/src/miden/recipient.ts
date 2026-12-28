import { BridgeError } from '../core/errors.ts';

/** Route parsers check the network and encoding. Ask Miden to validate
 * the account itself before requesting a quote or sending a deposit. */
export async function validateRecipient(id: string) {
  const { AccountId } = await import('@miden-sdk/miden-sdk');
  try {
    const account = id.startsWith('0x') ? AccountId.fromHex(id) : AccountId.fromBech32(id);
    account.free?.();
  } catch { throw new BridgeError('Invalid Miden account ID.'); }
}
