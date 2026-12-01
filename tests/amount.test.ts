import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatAmount, parseAmount } from '../src/miden/amount.ts';

test('USDCx input retains every base unit without floating-point rounding', () => {
  assert.equal(parseAmount('1,000001'), 1_000_001n);
  assert.equal(parseAmount('9007199254.740993'), 9_007_199_254_740_993n);
  assert.equal(formatAmount(1_000_001n), '1.000001');
  assert.equal(formatAmount(1_234_567_890n), '1,234.56789');
  for (const value of ['0', '-1', '1e2', '0,0000001', '9223372036854.775808']) {
    assert.throws(() => parseAmount(value), /amount/i);
  }
});
