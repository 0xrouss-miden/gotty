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
