import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AccountId, FungibleAsset } from '@miden-sdk/miden-sdk';
import { formatAmount, parseAmount, validateAmount } from '../src/miden/amount.ts';

test('USDCx input retains every base unit without floating-point rounding', () => {
  assert.equal(parseAmount('1,000001'), 1_000_001n);
  assert.equal(parseAmount('9007199254.740993'), 9_007_199_254_740_993n);
  assert.equal(formatAmount(1_000_001n), '1.000001');
  assert.equal(formatAmount(1_234_567_890n), '1,234.56789');
  assert.equal(formatAmount(-126n), '-0.000126');
  assert.equal(formatAmount(-1_234_567_890n), '-1,234.56789');
  for (const value of ['0', '-1', '1e2', '0,0000001', '9223372036854.775808']) {
    assert.throws(() => parseAmount(value), /amount/i);
  }
});

test('a comma before exactly three digits is refused because it can also group thousands', () => {
  for (const value of ['1,000', '12,345', '100,000', ' 1,250 ', '01,000', '0001,000', '00012,345', '999,999']) {
    assert.throws(() => parseAmount(value), /ambiguous.*1000 or 1\.25/, value);
  }
  // These have a single reading, including the decimal commas the SDK already accepted.
  for (const [value, units] of [['0,125', 125_000n], ['0000,125', 125_000n], ['1,5', 1_500_000n], ['1,25', 1_250_000n],
    ['1,0000', 1_000_000n], ['1234,567', 1_234_567_000n], ['1.000', 1_000_000n], ['1000', 1_000_000_000n]] as const) {
    assert.equal(parseAmount(value), units, value);
  }
});

test('every positive amount the SDK prints can be read back', () => {
  for (const units of [1n, 999_999n, 1_000_000n, 1_234_500_000n, 999_999_999_999n, 1_000_000_000_000n, 9_223_372_034_707_292_160n]) {
    assert.equal(parseAmount(formatAmount(units)), units, formatAmount(units));
  }
  for (const value of ['1,234,567', '1.234,56', '1,23.00', '1234,567.00', '0,123.45', '01,000.5', ',123.00', '1,234.', '1,234.5000001', '1.234.567']) {
    assert.throws(() => parseAmount(value), /amount/i, value);
  }
});

test('base-unit and decimal payments enforce the Miden fungible asset maximum', () => {
  const faucet = AccountId.fromHex('0x69817bcc6fb9f99127c2245f6979c5');
  const max = 9_223_372_034_707_292_160n;
  assert.equal(new FungibleAsset(faucet, max).amount(), max);
  assert.equal(validateAmount(max), max);
  assert.equal(parseAmount('9223372034707.292160'), max);
  assert.throws(() => new FungibleAsset(faucet, max + 1n), /exceeds the max/);
  assert.throws(() => validateAmount(max + 1n), /range/);
  assert.throws(() => parseAmount('9223372034707.292161'), /range/);
});
