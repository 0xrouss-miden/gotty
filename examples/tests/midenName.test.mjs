import assert from 'node:assert/strict';
import test from 'node:test';
import { Word } from '@miden-sdk/miden-sdk';
import { testnetMidenName } from '../shared/midenName.ts';

const issuerId = '0x3817b63f2cbdd551387e905c7b1a86';
const issuerPrefix = 0x3817b63f2cbdd551n, classSuffix = 0x387e905c7b1a8601n;
function hex(elements) {
  const word = new Word(BigUint64Array.from(elements));
  try { return word.toHex(); } finally { word.free?.(); }
}
function row(first, second, version = 1n, reserved = 0n) {
  return { kind: 'nonFungible', issuerId, vaultKey: hex([first, second, classSuffix, issuerPrefix]),
    value: hex([first, second, version, reserved]) };
}

test('testnet name labels require the complete collection, class and canonical value', () => {
  // The issuer documents alice as [2494434, 0, 1, 0]. The second vector uses both chunks.
  const alice = row(2494434n, 0n);
  assert.equal(testnetMidenName(alice), 'alice.miden');
  assert.equal(testnetMidenName(row(128496060174054742n, 3743720394883947n)), 'zzzzzzzzzzz1234567890.miden');
  for (const asset of [
    { ...alice, issuerId: '0xe6fd88960759c91135fccf4cd13e3f' },
    { ...alice, vaultKey: hex([2494434n, 0n, classSuffix, 0xe6fd88960759c911n]) },
    { ...alice, vaultKey: hex([2494434n, 0n, classSuffix ^ 1n, issuerPrefix]) },
    { ...alice, value: row(1n, 0n).value },
    row(2494434n, 0n, 2n), row(2494434n, 0n, 1n, 1n),
    row(37n, 0n), row(0n, 0n), row(1n, 1n), row(37n ** 11n + 1n, 0n),
  ]) assert.equal(testnetMidenName(asset), undefined);
});
