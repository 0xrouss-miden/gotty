/** Kept independent of service URLs so receipt readers and iframe clients stay lightweight. */
export const testnetGenesis = '0x280189b64c3a22c9d8e6e6c2cd567f58c528fee3b73724a6d855066642d7e567';
export const mainnetGenesis = '0x059cbb0195177b6e39f64f489912ef503cd8d3dffdf1a38b31f3cb504d1ebcef';
export type MidenNetworkName = 'testnet' | 'mainnet';

/** Before explicit selection, Gotty's only deployment was this Testnet. Keep its saved keys byte-for-byte. */
export type NetworkScope =
  | Readonly<{ network: 'testnet'; genesisCommitment?: never }>
  | Readonly<{ network: 'mainnet'; genesisCommitment: string }>;

const testnet = /* @__PURE__ */ Object.freeze({ network: 'testnet' } as const);
const mainnet = /* @__PURE__ */ Object.freeze({ network: 'mainnet', genesisCommitment: mainnetGenesis } as const);

export function networkScope(network: MidenNetworkName): NetworkScope {
  if (network === 'mainnet') return mainnet;
  if (network === 'testnet') return testnet;
  throw new TypeError('Unknown Miden network.');
}

export function matchesScope(key: NetworkScope) {
  return key.network === 'testnet' ? key.genesisCommitment === undefined
    : key.network === 'mainnet' && key.genesisCommitment === mainnetGenesis;
}

/** Existing Testnet records have neither field. Mainnet always carries both. */
export type SavedNetwork = Readonly<{ network?: MidenNetworkName; genesisCommitment?: string }>;

export function recordScope(network: MidenNetworkName = 'testnet'): SavedNetwork {
  return network === 'testnet' ? {} : networkScope(network);
}

export function matchesRecordScope({ network, genesisCommitment }: SavedNetwork, selected: MidenNetworkName) {
  return selected === 'mainnet' ? network === selected && genesisCommitment === mainnetGenesis
    : selected === 'testnet' && (network === undefined || network === selected) && genesisCommitment === undefined;
}
