import type { Hex } from 'viem';

// Miden's fungible asset limit applies to destination base units, after scaling.
export const maxMidenAmount = 2n ** 63n - 2n ** 31n;

export const isHash = (value: unknown): value is Hex => typeof value === 'string' && /^0x[0-9a-f]{64}$/i.test(value);

/** Keep a wallet's all-zero placeholder distinct from a transaction ID. */
export function isTransactionHash(value: unknown): value is Hex {
  return isHash(value) && BigInt(value) !== 0n;
}

export function midenTransactionId(value: unknown): Hex {
  if (!isTransactionHash(value)) throw new Error('Invalid Miden transaction ID.');
  return value.toLowerCase() as Hex;
}
