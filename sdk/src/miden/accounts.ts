import { AccountSelectionRequiredError, PilotError } from './errors.ts';
import { whileActive } from '../lifetime.ts';

export interface AccountSelection {
  /** Previously chosen Miden account ID, as returned by the session. */
  accountId?: string;
  selectAccount?: (accountIds: readonly string[], signal: AbortSignal) => string | Promise<string>;
}

export async function chooseAccount(
  compatibleIds: readonly string[], { accountId, selectAccount }: AccountSelection, signal: AbortSignal,
): Promise<string> {
  signal.throwIfAborted();
  if (!compatibleIds.length) throw new PilotError('This wallet has no Miden account with a compatible signing policy.');
  const choices = Object.freeze([...compatibleIds].sort());
  let selected = accountId;
  if (selected === undefined) {
    if (choices.length === 1) return choices[0];
    if (!selectAccount) throw new AccountSelectionRequiredError(choices);
    selected = await whileActive(signal, () => selectAccount(choices, signal));
  }
  signal.throwIfAborted();
  const match = choices.find(id => id.toLowerCase() === selected?.toLowerCase());
  if (!match) throw new PilotError('The selected Miden account is unavailable for this wallet.');
  return match;
}
