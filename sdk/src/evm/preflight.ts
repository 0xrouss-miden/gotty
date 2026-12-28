import { WalletRequestError } from '../miden/errors.ts';

// Only these SDK methods report the final handoff. A custom signer may
// already have asked for a signature by the time it calls the check again.
export const reportsPrompt = new WeakSet<(...args: never[]) => unknown>();
export type PromptCheck = (() => Promise<void>) & { onPrompt?: () => void };

/** Only an SDK-owned connector knows whether its wallet call has started.
 * Keep an initial account read distinct from the same read after signing. */
export class WalletPreparationError extends Error {}

export function failWalletPreparation(cause: unknown): never {
  if (cause instanceof WalletRequestError || (cause instanceof Error && cause.name === 'AbortError')) throw cause;
  throw new WalletPreparationError('Could not verify the wallet before signing.', { cause });
}
