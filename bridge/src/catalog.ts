import type { Address, Hex } from 'viem';
import { arbitrumSepolia, arcTestnet, baseSepolia, sepolia } from './chains.ts';
import { arcRoute } from './providers/arc/terms.ts';
import { BridgeError } from './core/errors.ts';
import type { FundingChain, FundingRoute } from './core/types.ts';

// bridge-portal token-connections v6 and Testnet wallet-config 15.
// This module is deliberately free of provider clients and signing code.
export const directArc = Object.freeze({
  id: arcRoute.id, provider: 'xreserve', chain: arcTestnet, symbol: 'USDC', token: arcRoute.usdc, decimals: 6,
  faucetId: arcRoute.faucetId, destinationSymbol: 'USDCx', destinationDecimals: 6,
} as const);

function route(name: string, chain: FundingChain, domain: number, token: Address) {
  return Object.freeze({
    id: 'circle:' + name + ':miden-testnet:v1', provider: 'xreserve', chain, token, domain,
    symbol: 'USDC', decimals: 6, destinationSymbol: 'USDCx', destinationDecimals: 6, faucetId: arcRoute.faucetId,
  } as const satisfies FundingRoute & { domain: number });
}

export const cctpRoutes = Object.freeze([
  route('sepolia', sepolia, 0, '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238'),
  route('base-sepolia', baseSepolia, 6, '0x036CbD53842c5426634e7929541eC2318f3dCF7e'),
  route('arbitrum-sepolia', arbitrumSepolia, 3, '0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d'),
]);

const common = { provider: 'agglayer', chain: sepolia, decimals: 18, destinationDecimals: 8 } as const;
export const agglayerRoutes: readonly FundingRoute[] = Object.freeze([
  Object.freeze({ ...common, id: 'agglayer:sepolia:eth:miden-testnet:v1', symbol: 'ETH', destinationSymbol: 'ETH',
    faucetId: '0x7c6d1dc7fb7045913d524bbef017f5' } as const),
  Object.freeze({ ...common, id: 'agglayer:sepolia:usdc:miden-testnet:v1', symbol: 'USDC', destinationSymbol: 'USDC',
    token: '0x2bb4ffd7e2c6d432b697554efd77fa13bdbefd69', faucetId: '0xb41aed8db850a3d140fc2079216c60' } as const),
]);

function pair(symbol: string, token: Address, faucetId: Hex) {
  return Object.freeze({
    id: `epoch:sepolia:${symbol.toLowerCase()}:miden-testnet:v1`, provider: 'epoch' as const, chain: sepolia,
    symbol, decimals: 18, token, faucetId, destinationSymbol: symbol, destinationDecimals: 6,
  });
}

// The four active receive pairs in bridge-portal's testnet token-connections v6.
export const epochRoutes = Object.freeze([
  pair('USDC', '0x2BB4FfD7E2c6D432b697554Efd77fA13bdbefd69', '0x5b043dcb48d5721106f7a1ceb2b804'),
  pair('DAI', '0xc30f1Ce05d1434d484E9A47283aA925fc8A8699a', '0xd41499b8f142ad9119fd9da357a3b2'),
  pair('USDT', '0xc04d2869665Be874881133943523723Be5782720', '0x0ead4362a745e7d1790d75ea779611'),
  pair('WBTC', '0x9b2a2754a9182fD65360E23afCDf3BeFF51796E9', '0x1b22d80328f58c5171f67a85f170a3'),
]);

export const testnetRoutes: readonly FundingRoute[] = Object.freeze([
  directArc, ...cctpRoutes, ...agglayerRoutes, ...epochRoutes,
]);

export function fundingRoute(id: string) {
  const match = testnetRoutes.find(route => route.id === id);
  if (!match) throw new BridgeError('Select a supported Miden Testnet deposit.');
  return match;
}
