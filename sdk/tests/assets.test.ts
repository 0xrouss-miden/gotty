import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AccountId, VaultAsset, Word } from '@miden-sdk/miden-sdk';
import { describeAsset } from '../src/miden/account/assets.ts';

test('vault entries retain issuer base units and complete, reconstructible NFT words', () => {
  const issuerId = '0x69817bcc6fb9f99127c2245f6979c5';
  const issuer = AccountId.fromHex(issuerId);
  const amount = 9_007_199_254_741_094n;
  assert.deepEqual(describeAsset(VaultAsset.fungible(issuer, amount)), { kind: 'fungible', issuerId, amount });

  const key = new Word(new BigUint64Array([17n, 22n, issuer.suffix().asInt() | 1n, issuer.prefix().asInt()]));
  const limbs = [17n, 22n, 18_014_398_509_481_985n, 4n];
  const asset = VaultAsset.nonFungible({ key, value: new Word(new BigUint64Array(limbs)) });
  const snapshot = describeAsset(asset);
  assert.equal(snapshot.kind, 'nonFungible');
  assert.equal(snapshot.issuerId, issuerId);
  const recovered = VaultAsset.nonFungible({ key: Word.fromHex(snapshot.vaultKey), value: Word.fromHex(snapshot.value) });
  assert.deepEqual(Array.from(recovered.intoWord().toU64s()), limbs);
  assert.equal(recovered.vaultKey().toHex(), key.toHex());
});
