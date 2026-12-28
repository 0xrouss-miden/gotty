import type { WalletRequestError } from '../miden/connection-errors.ts';

// Only these SDK methods report the final handoff. A custom signer may
// already have asked for a signature by the time it calls the check again.
export const reportsPrompt = new WeakSet<(...args: never[]) => unknown>();
export type PromptCheck = (() => Promise<void>) & { onPrompt?: () => void };

/** A refusal observed by the connector handling this exact offline prompt.
 * A forwarded WalletRequestError may describe only a fallback wallet. */
export class WalletPromptRefusedError extends Error {
  declare readonly cause: WalletRequestError;
  constructor(cause: WalletRequestError) {
    super(cause.message, { cause });
  }
}

/** Only an SDK-owned connector knows whether its wallet call has started.
 * Keep an initial account read distinct from the same read after signing. */
export class WalletPreparationError extends Error {}

export function failWalletPreparation(cause: unknown): never {
  // A provider can abort its own read. The outer signer checks the actual
  // operation signal separately, including when both errors are AbortErrors.
  throw new WalletPreparationError('Could not verify the wallet before signing.', { cause });
}
