import { PilotError } from './errors.ts';

const DECIMALS = 6;
const SCALE = 10n ** BigInt(DECIMALS);

export function parseAmount(input: string): bigint {
  const match = /^(\d{1,13})(?:[.,](\d{1,6}))?$/.exec(input.trim());
  if (!match) throw new PilotError('Enter an amount with up to six decimal places.');
  const amount = BigInt(match[1]) * SCALE + BigInt((match[2] ?? '').padEnd(DECIMALS, '0'));
  return validateAmount(amount);
}

export function validateAmount(amount: bigint): bigint {
  if (typeof amount !== 'bigint' || amount <= 0n || amount >= 2n ** 63n) throw new PilotError('The amount is outside the allowed range.');
  return amount;
}

export function formatAmount(value: bigint): string {
  const integer = new Intl.NumberFormat('en-US').format(value / SCALE);
  const fraction = (value % SCALE).toString().padStart(DECIMALS, '0').replace(/0+$/, '').padEnd(2, '0');
  return `${integer}.${fraction}`;
}
