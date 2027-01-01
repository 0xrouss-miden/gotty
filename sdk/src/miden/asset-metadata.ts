import { addressHex } from './account-encoding.ts';
import { networkScope, type MidenNetworkName, type NetworkScope } from './deployment.ts';
import { PilotError } from './connection-errors.ts';

export type MidenAsset = NetworkScope & Readonly<{ faucetId: string; symbol: string; decimals: number }>;

export const testnetFeeId = '0x4cbdcaffe75f0a317482224dae6436';
export const mainnetFeeId = '0xe69e6ca6e39df1b10c1e5399399feb';

// Public Miden wallet-config issuers checked against BasicFungibleFaucetComponent on each chain.
// This is a display list, never a lookup by ticker or permission to spend.
const issuers: Record<MidenNetworkName, Record<string, readonly [symbol: string, decimals: number]>> = {
  testnet: {
    [testnetFeeId]: ['USDCx', 6],
    '0x750052a4af10cd51141f52c0ec2ada': ['IMIDEN', 8],
    '0xe33498f1176661512b5ac4ded86ec7': ['IETH', 8],
    '0x094698fc4bc531d136db0866f38902': ['IUSDT', 8],
    '0xaf8444c4a7c091114666adba25c5d0': ['IBTC', 8],
  },
  mainnet: {
    [mainnetFeeId]: ['USDCx', 6],
    '0x3084d3c389ececd15fda9770d18c8a': ['WBTC', 8],
    '0x419f8f4bff72959132aa7cea15a4c1': ['ETH', 8],
    '0x5cb79d29507d3ad17bb6dc60279e89': ['USDT', 6],
    '0xf4f3dd3678997811522164320be4be': ['SOL', 8],
  },
};

/** Enumerated only by the live issuer contract check. */
export function knownIssuers(network: MidenNetworkName) {
  return Object.keys(issuers[network]);
}

function belongsElsewhere(faucetId: string, network: MidenNetworkName) {
  const other = network === 'testnet' ? 'mainnet' : 'testnet';
  return !Object.hasOwn(issuers[network], faucetId) && Object.hasOwn(issuers[other], faucetId);
}

/** Lightweight check before a frame discloses a private payment or reserves an order. */
export function networkAddressHex(value: unknown, network: MidenNetworkName, requireBasic = false) {
  const id = addressHex(value, network, requireBasic);
  if (id && !belongsElsewhere(id, network)) return id;
}

export function isNetworkAddress(value: unknown, network: MidenNetworkName, requireBasic = false): value is string {
  return !!networkAddressHex(value, network, requireBasic);
}

/** No network requests. Show unknown assets as their issuer plus the integer amount in base units. */
export function getMidenAsset(network: MidenNetworkName, issuer: string): MidenAsset | undefined {
  const scope = networkScope(network);
  const faucetId = addressHex(issuer, network);
  if (!faucetId) return;
  const entry = issuers[network][faucetId];
  if (entry) return Object.freeze({ ...scope, faucetId, symbol: entry[0], decimals: entry[1] });
}

/** Never silently relabel a known issuer from the other deployment, including its raw hex form. */
export function checkIssuer(faucetId: string, network: MidenNetworkName) {
  if (belongsElsewhere(faucetId, network)) {
    throw new PilotError('This issuer belongs to another Miden network.');
  }
  return faucetId;
}
