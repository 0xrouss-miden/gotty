import { mainnetGenesis, type MidenNetworkName } from '../deployment.ts';

// Records predating explicit deployment selection are bound to the original Testnet.
const testnet = Object.freeze({ version: 1, network: 'testnet' } as const);
const mainnet = Object.freeze({
  version: 2, network: 'mainnet', genesisCommitment: mainnetGenesis,
} as const);

export type OperationDeployment =
  | (typeof testnet & { readonly genesisCommitment?: never })
  | Readonly<{ version: 2; network: 'mainnet'; genesisCommitment: string }>;

export function operationDeployment(network: MidenNetworkName = 'testnet'): OperationDeployment {
  if (network === 'mainnet') return mainnet;
  if (network === 'testnet') return testnet;
  throw new TypeError('Unknown Miden network.');
}

export function matchesDeployment(record: { version?: unknown; network?: unknown; genesisCommitment?: unknown }, expected: MidenNetworkName): boolean {
  if (expected !== 'testnet' && expected !== 'mainnet') return false;
  const identity = operationDeployment(expected);
  return identity.network === expected && record.network === expected && record.version === identity.version && record.genesisCommitment === identity.genesisCommitment;
}
