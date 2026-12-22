import { InsufficientBalanceError } from '../errors.ts';

// The kernel's ERR_VAULT_FUNGIBLE_ASSET_AMOUNT_LESS_THAN_AMOUNT_TO_WITHDRAW. Browsers receive its code and Node its text.
const SHORTFALL_CODE = '644413868907058392';
const SHORTFALL_TEXT = 'failed to remove the fungible asset from the vault';

/** The kernel withdraws the fee before it returns a summary. Callers first check the assets that the operation spends. */
export async function reportMissingFee<T>(execution: Promise<T>): Promise<T> {
  try { return await execution; }
  catch (error) {
    const { masm, message } = (error ?? {}) as { masm?: { errorCode?: unknown }; message?: unknown };
    if (masm?.errorCode !== SHORTFALL_CODE && !String(message).includes(SHORTFALL_TEXT)) throw error;
    throw new InsufficientBalanceError('fee', 'Insufficient native balance to pay the transaction fee.', error);
  }
}
