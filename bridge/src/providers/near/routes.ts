import { base58, base58check, bech32, bech32m } from '@scure/base';
import { isAddress, sha256, zeroAddress, type Address, type Hex } from 'viem';
import { canonicalHash, isTransactionHash } from '../../core/validation.ts';

// Receive direction only. Pins from bridge-portal src/config/near/mainnet.json.
const miden = {
  wBTC: '0x3084d3c389ececd15fda9770d18c8a', USDT: '0x5cb79d29507d3ad17bb6dc60279e89',
  ETH: '0x419f8f4bff72959132aa7cea15a4c1', USDCx: '0xe69e6ca6e39df1b10c1e5399399feb',
  WSOL: '0xf4f3dd3678997811522164320be4be',
} as const;
const chains = {
  ethereum: [1, 'eth'], base: [8453, 'base'], arbitrum: [42161, 'arb'], polygon: [137, 'pol'], robinhood: [4663, 'hood'],
} as const;
const destinations = {
  USDC: 'USDCx', USDT: 'USDT', USDT0: 'USDT', ETH: 'ETH', SOL: 'WSOL',
  BTC: 'wBTC', wBTC: 'wBTC', cbBTC: 'wBTC', xBTC: 'wBTC',
} as const satisfies Record<string, keyof typeof miden>;
type Symbol = keyof typeof destinations;
type Evm = keyof typeof chains;
type Source =
  | { network: Evm; chainId: number; token?: Address }
  | { network: 'bitcoin' }
  | { network: 'solana'; mint?: string }
  | { network: 'near'; contractId: string };

export type NearRoute = Readonly<Source & {
  id: string; symbol: string; decimals: number; originAsset: string;
  destinationSymbol: keyof typeof miden; destinationDecimals: number; destinationAsset: string; faucetId: Hex;
}>;

function pair(source: Source, symbol: Symbol, originAsset: string): NearRoute {
  const { network } = source;
  const destinationSymbol = destinations[symbol];
  const faucetId = miden[destinationSymbol];
  const destinationDecimals = destinationSymbol.startsWith('USD') ? 6 : 8;
  return Object.freeze({
    ...source, id: ('mainnet:near-' + network + '-' + symbol + '-to-miden-' + destinationSymbol).toLowerCase(),
    symbol, decimals: symbol === 'ETH' ? 18 : symbol === 'SOL' ? 9 : destinationDecimals,
    originAsset, destinationSymbol, destinationDecimals, faucetId,
    destinationAsset: network === 'bitcoin' ? '1cs_v1:miden:ft:' + faucetId : 'nep141:miden-' + faucetId + '.omft.near',
  });
}

function evm(network: Evm, symbol: Symbol, token?: Address) {
  const [chainId, prefix] = chains[network];
  return pair({ network, chainId, ...(token && { token }) }, symbol,
    'nep141:' + prefix + (token ? '-' + token : '') + (network === 'polygon' ? '.omdep.near' : '.omft.near'));
}
function near(symbol: Symbol, contractId: string) {
  return pair({ network: 'near', contractId }, symbol, 'nep141:' + contractId);
}
function spl(symbol: Symbol, mint: string, asset: string) {
  return pair({ network: 'solana', mint }, symbol, 'nep141:sol-' + asset + '.omft.near');
}

export const nearRoutes: readonly NearRoute[] = Object.freeze([
  evm('ethereum', 'wBTC', '0x2260fac5e5542a773aa44fbcfedf7c193bc2c599'),
  evm('ethereum', 'USDT', '0xdac17f958d2ee523a2206206994597c13d831ec7'),
  evm('ethereum', 'ETH'),
  evm('ethereum', 'USDC', '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48'),
  evm('base', 'USDC', '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'),
  evm('base', 'cbBTC', '0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf'),
  evm('arbitrum', 'ETH'),
  evm('base', 'ETH'),
  evm('arbitrum', 'USDC', '0xaf88d065e77c8cc2239327c5edb3a432268e5831'),
  evm('arbitrum', 'USDT0', '0xfd086bc7cd5c481dcc9c85ebe478a1c0b69fcbb9'),
  evm('polygon', 'USDT', '0xc2132d05d31c914a87c6611c10748aeb04b58e8f'),
  evm('polygon', 'USDC', '0x3c499c542cef5e3811e1192ce70d8cc03d5c3359'),
  evm('robinhood', 'ETH'),
  pair({ network: 'bitcoin' }, 'BTC', '1cs_v1:btc:native:coin'),
  pair({ network: 'solana' }, 'SOL', 'nep141:sol.omft.near'),
  spl('USDC', 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', '5ce3bf3a31af18be40ba30f721101b4341690186'),
  spl('USDT', 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', 'c800a4bd850783ccb82c2b2c7e84175443606352'),
  spl('xBTC', 'CtzPWv73Sn1dMGVU3ZtLv9yWSyUAanBni19YWDaznnkn', '91914f13d3b54f8126a2824d71632d4b078d7403'),
  near('USDC', '17208628f84f5d6ad33f0da3bbbeb27ffcb398eac501a31bd6ad2011e36133a1'),
  near('USDT', 'usdt.tether-token.near'),
  near('wBTC', '2260fac5e5542a773aa44fbcfedf7c193bc2c599.factory.bridge.near'),
  near('ETH', 'eth.bridge.near'),
]);

export function nearRoute(id: string) {
  const route = nearRoutes.find(item => item.id === id);
  if (!route) throw new Error('Unsupported NEAR Intents inbound route.');
  return route;
}

function bitcoinAddress(address: string) {
  if (/^bc1/i.test(address)) {
    const codec = /^bc1p/i.test(address) ? bech32m : bech32;
    const decoded = codec.decodeUnsafe(address);
    if (!decoded) return false;
    const { prefix, words } = decoded;
    const size = codec.fromWords(words.slice(1)).length;
    return prefix === 'bc' && (words[0] === 0 && (size === 20 || size === 32) || words[0] === 1 && size === 32);
  }
  const bytes = base58check(input => sha256(input, 'bytes')).decode(address);
  return bytes.length === 21 && (bytes[0] === 0 || bytes[0] === 5);
}

function base58Length(value: string, length: number) {
  const bytes = base58.decode(value);
  return bytes.length === length && bytes.some(byte => byte !== 0);
}

export function validAddress(route: NearRoute, address: unknown): address is string {
  if (typeof address !== 'string' || address.length > 90) return false;
  try {
    switch (route.network) {
      case 'bitcoin': return bitcoinAddress(address);
      case 'solana': return base58Length(address, 32);
      case 'near': return address.length >= 2 && address.length <= 64 && !address.endsWith('.testnet') &&
        /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/.test(address);
      default: return isAddress(address) && address !== zeroAddress;
    }
  } catch { return false; }
}

export function sameSender(route: NearRoute, a: string, b: string) {
  if (!validAddress(route, a) || !validAddress(route, b)) return false;
  // Bech32 permits either case, but never mixed case. Base58 is case-sensitive.
  const ignoreCase = 'chainId' in route || (route.network === 'bitcoin' && /^bc1/i.test(a));
  return ignoreCase ? a.toLowerCase() === b.toLowerCase() : a === b;
}

export function sourceHash(route: NearRoute, hash: unknown): string {
  if (typeof hash === 'string' && hash.length <= 88) {
    if (route.network === 'near' || route.network === 'solana') {
      if (/^[1-9A-HJ-NP-Za-km-z]+$/.test(hash) && base58Length(hash, route.network === 'near' ? 32 : 64)) return hash;
    } else if (route.network === 'bitcoin') {
      if (/^[a-f0-9]{64}$/i.test(hash) && BigInt('0x' + hash)) return hash.toLowerCase();
    } else if (isTransactionHash(hash)) return canonicalHash(hash);
  }
  throw new Error('Invalid source transaction hash.');
}
