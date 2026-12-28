import { defineChain, type Chain } from 'viem';
import { arbitrumSepolia as arbitrum, baseSepolia as base, sepolia as ethereum } from 'viem/chains';
import type { FundingChain } from './core/types.ts';

// viem shares its chain objects across the app. Copy the nested data before
// freezing it, retaining callable formatters and serializers on L2 chains.
function copySettings<T>(value: T): T {
  if (!value || typeof value !== 'object') return value;
  const copy = Array.isArray(value) ? value.map(copySettings)
    : Object.fromEntries(Object.entries(value).map(([name, item]) => [name, copySettings(item)]));
  return Object.freeze(copy) as T;
}

function pinnedChain<const T extends Chain>(source: T) {
  // Define a fresh extend() method bound to the bridge's own settings.
  return Object.freeze(defineChain(copySettings(source)));
}

export const sepolia: FundingChain = pinnedChain(ethereum);
export const baseSepolia: FundingChain = pinnedChain(base);
export const arbitrumSepolia: FundingChain = pinnedChain(arbitrum);
export const arcTestnet = pinnedChain({
  id: 5042002, name: 'Arc Testnet', testnet: true,
  nativeCurrency: { name: 'USDC', symbol: 'USDC', decimals: 18 },
  rpcUrls: { default: { http: ['https://rpc.testnet.arc.io'] } },
  blockExplorers: { default: { name: 'Arc explorer', url: 'https://explorer.testnet.arc.io' } },
});
