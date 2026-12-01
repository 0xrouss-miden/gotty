import type { VaultAsset } from '@miden-sdk/miden-sdk';

import type { AccountAsset } from './types.ts';
export type { AccountAsset } from './types.ts';

export function describeAsset(asset: VaultAsset): AccountAsset {
  const issuerId = asset.faucetId().toString();
  if (asset.kind() === 'fungible') return { kind: 'fungible', issuerId, amount: asset.asFungible().amount() };
  return { kind: 'nonFungible', issuerId, vaultKey: asset.vaultKey().toHex(), value: asset.intoWord().toHex() };
}
