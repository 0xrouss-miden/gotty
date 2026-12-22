import { PilotError } from './errors.ts';

const DECIMALS = 6;
const SCALE = 10n ** BigInt(DECIMALS);
// Miden AssetAmount's largest positive value is (Goldilocks field modulus − 1) / 2.
const MAX_ASSET_AMOUNT = 2n ** 63n - 2n ** 31n;

/** Read decimal text with a point or a comma. Thousands may be grouped only as formatAmount prints them, with a decimal point. */
export function parseAmount(input: string): bigint {
  const text = input.trim();
  // “1,000” is one thousand to some people and one to others, with or without leading zeros. “0,125” can only mark decimals.
  if (/^0*[1-9]\d{0,2},\d{3}$/.test(text)) {
    throw new PilotError('This amount is ambiguous. Use a point for decimals and no thousands separator, such as 1000 or 1.25.');
  }
  const plain = /^[1-9]\d{0,2}(?:,\d{3})+\.\d{1,6}$/.test(text) ? text.replaceAll(',', '') : text;
  const match = /^(\d{1,13})(?:[.,](\d{1,6}))?$/.exec(plain);
  if (!match) throw new PilotError('Enter an amount with up to six decimal places.');
  const amount = BigInt(match[1]) * SCALE + BigInt((match[2] ?? '').padEnd(DECIMALS, '0'));
  return validateAmount(amount);
}

export function validateAmount(amount: bigint): bigint {
  if (typeof amount !== 'bigint' || amount <= 0n || amount > MAX_ASSET_AMOUNT) throw new PilotError('The amount is outside the allowed range.');
  return amount;
}

export function formatAmount(value: bigint): string {
  if (value < 0n) return `-${formatAmount(-value)}`;
  const integer = new Intl.NumberFormat('en-US').format(value / SCALE);
  const fraction = (value % SCALE).toString().padStart(DECIMALS, '0').replace(/0+$/, '').padEnd(2, '0');
  return `${integer}.${fraction}`;
}
