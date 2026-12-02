import { formatAmount, parseAmount, PilotError } from '@gotty/miden';

// Canonical account ID of the USDCx issuer in midenTestnet.
const usdcxIssuer = '0x4cbdcaffe75f0a317482224dae6436';

export function isUsdcx(faucetId: string) {
  return faucetId === usdcxIssuer;
}

export function displayAmount(amount: bigint, faucetId: string) {
  if (isUsdcx(faucetId)) return { value: amount < 0n ? `−${formatAmount(-amount)}` : formatAmount(amount), unit: 'USDCx' };
  return { value: amount.toString(), unit: amount === 1n ? 'base unit' : 'base units' };
}

export function amountText(amount: bigint, faucetId: string) {
  const { value, unit } = displayAmount(amount, faucetId);
  return `${value} ${unit}`;
}

export function parseAssetAmount(input: string, faucetId: string) {
  if (isUsdcx(faucetId)) return parseAmount(input);
  const digits = input.trim();
  if (!/^\d{1,19}$/.test(digits)) throw new PilotError('Enter a positive whole number of base units.');
  return BigInt(digits);
}
