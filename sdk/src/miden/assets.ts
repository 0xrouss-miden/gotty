import type { VaultAsset } from '@miden-sdk/miden-sdk';

export type AccountAsset =
  | { kind: 'fungible'; issuerId: string; amount: bigint }
  | { kind: 'nonFungible'; issuerId: string; vaultKey: string; value: string };

export function describeAsset(asset: VaultAsset): AccountAsset {
  const issuerId = asset.faucetId().toString();
  if (asset.kind() === 'fungible') return { kind: 'fungible', issuerId, amount: asset.asFungible().amount() };
  return { kind: 'nonFungible', issuerId, vaultKey: asset.vaultKey().toHex(), value: asset.intoWord().toHex() };
}
