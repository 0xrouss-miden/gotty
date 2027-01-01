import { PilotError } from './connection-errors.ts';

// Miden's standard fungible faucet supports 0–12 decimals. USDCx uses six on both deployments.
function scale(decimals: number) {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 12) throw new PilotError('Invalid asset decimals.');
  return 10n ** BigInt(decimals);
}

/** Use the verified issuer's precision. Only a decimal point disambiguates grouped thousands. */
export function parseAmount(input: string, decimals = 6): bigint {
  const unit = scale(decimals);
  const text = input.trim();
  if (/^0*[1-9]\d{0,2},\d{3}$/.test(text)) {
    throw new PilotError('This amount is ambiguous. Use 1000 or 1.25.');
  }
  const plain = /^[1-9]\d{0,2}(?:,\d{3})+\.\d{1,12}$/.test(text) ? text.replaceAll(',', '') : text;
  const match = /^(\d{1,19})(?:[.,](\d{1,12}))?$/.exec(plain);
  if (!match || (match[2]?.length ?? 0) > decimals) throw new PilotError('Invalid amount or decimal precision.');
  return validateAmount(BigInt(match[1]) * unit + BigInt((match[2] ?? '').padEnd(decimals, '0')));
}

export function validateAmount(amount: bigint): bigint {
  if (typeof amount !== 'bigint' || amount <= 0n || amount > 9_223_372_034_707_292_160n) throw new PilotError('The amount is outside the allowed range.');
  return amount;
}

export function formatAmount(value: bigint, decimals = 6): string {
  const unit = scale(decimals);
  if (!decimals) return value.toString();
  if (value < 0n) return `-${formatAmount(-value, decimals)}`;
  const fraction = (value % unit).toString().padStart(decimals, '0').replace(/0+$/, '').padEnd(Math.min(2, decimals), '0');
  return `${new Intl.NumberFormat('en-US').format(value / unit)}.${fraction}`;
}
