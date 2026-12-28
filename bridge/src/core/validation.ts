import type { Hex } from 'viem';

// Miden's fungible asset limit applies to destination base units, after scaling.
export const maxMidenAmount = 2n ** 63n - 2n ** 31n;

export const isHash = (value: unknown): value is Hex => typeof value === 'string' && /^0x[0-9a-f]{64}$/i.test(value);
