import { getMidenAsset, mainnetFeeId, networkAddressHex, testnetFeeId } from './asset-metadata.ts';
import { midenMainnet, midenTestnet } from './profiles.ts';
import type { MidenNetworkName } from './deployment.ts';
import { PilotError } from './connection-errors.ts';

export type { MidenNetworkName, NetworkScope } from './deployment.ts';

export interface MidenNetwork {
  /** An omitted name selects the legacy Testnet configuration only. */
  network?: MidenNetworkName;
  genesisCommitment?: string;
  guardianCommitment?: string;
  guardianUrl: string;
  rpcUrl: string;
  proverUrl: string;
  tokenId: string;
  tokenDecimals?: number;
  noteTransportUrl?: string;
}

export { midenMainnet, midenTestnet };

export type NetworkProfile = Readonly<Required<Omit<MidenNetwork, 'noteTransportUrl'>> & { noteTransportUrl?: string }>;

export function deployment(network: MidenNetworkName) {
  if (network === 'mainnet') return midenMainnet;
  if (network === 'testnet') return midenTestnet;
  throw new PilotError('Choose a supported Miden network.');
}

export function guardianEnvironment(network: MidenNetworkName) {
  return network === 'mainnet' ? 'cedar' : 'testnet';
}

/** Compare operator identity without rewriting a host's URL, browser origin or legacy storage key. */
export function serviceIdentity(value: string) {
  const url = new URL(value);
  url.hostname = url.hostname.replace(/\.$/, '');
  return url.href;
}

function endpoint(value: string, network: MidenNetworkName) {
  const invalid = () => new PilotError('Supply a secure service URL for the selected Miden network.');
  if (typeof value !== 'string' || !/^https?:\/\//i.test(value) || /[\s?#\\]/.test(value)) throw invalid();
  let url: URL;
  try { url = new URL(value); } catch { throw invalid(); }
  const host = url.hostname.replace(/\.$/, '');
  const local = network === 'testnet' && ['localhost', '127.0.0.1', '[::1]'].includes(host);
  if ((!local && url.protocol !== 'https:') || url.username || url.password) throw invalid();
  const other = network === 'mainnet' ? midenTestnet : midenMainnet;
  if (host === new URL(other.guardianUrl).hostname || (network === 'mainnet'
    ? host.endsWith('.testnet.miden.io') : /\.(?:mainnet|cedar)\.miden\.io$/.test(host))) throw invalid();
  return value;
}

/** Capture host getters once, before a wallet prompt. Never infer a chain from the RPC or its response. */
export function snapshotNetwork(input: MidenNetwork): NetworkProfile {
  if (!input || typeof input !== 'object') throw new PilotError('Supply a Miden network configuration.');
  const { network = 'testnet', genesisCommitment, guardianCommitment, guardianUrl, rpcUrl, proverUrl, tokenId,
    tokenDecimals, noteTransportUrl } = input;
  const selected = deployment(network);
  const legacy = network === 'testnet';
  const guardian = endpoint(guardianUrl, network);
  const rpc = endpoint(rpcUrl, network);
  const officialGuardian = new URL(guardian).hostname.replace(/\.$/, '') === new URL(selected.guardianUrl).hostname;
  const genesis = legacy && genesisCommitment === undefined ? selected.genesisCommitment : genesisCommitment;
  const pin = legacy && officialGuardian && guardianCommitment === undefined
    ? selected.guardianCommitment : guardianCommitment;
  if (genesis !== selected.genesisCommitment || typeof pin !== 'string' || !/^0x[0-9a-f]{64}$/.test(pin) ||
      /^0x0+$/.test(pin) || (officialGuardian && pin !== selected.guardianCommitment) ||
      pin === (legacy ? midenMainnet : midenTestnet).guardianCommitment) {
    throw new PilotError('Check the genesis and Guardian commitments for this Miden deployment.');
  }
  const issuer = legacy ? testnetFeeId : mainnetFeeId;
  // A custom Testnet node may specify its own protocol issuer. It must also match both synced client reads.
  const customTestnet = legacy && new URL(rpc).hostname.replace(/\.$/, '') !== new URL(selected.rpcUrl).hostname;
  const fee = networkAddressHex(tokenId, network);
  const known = fee && getMidenAsset(network, fee);
  // Only legacy custom Testnet configurations can lack registered precision. Preserve their six-decimal default.
  const decimals = known ? known.decimals : tokenDecimals ?? selected.tokenDecimals;
  if (!fee || (!customTestnet && fee !== issuer) || !Number.isInteger(decimals) || decimals < 0 || decimals > 12 ||
      (tokenDecimals !== undefined && tokenDecimals !== decimals)) {
    throw new PilotError('Check the fee issuer and decimals for this Miden network.');
  }
  const transport = legacy && noteTransportUrl === undefined ? selected.noteTransportUrl : noteTransportUrl;
  if (!transport) throw new PilotError('Supply a note transport for this Miden network.');
  return Object.freeze({
    network, genesisCommitment: genesis, guardianCommitment: pin, tokenId, tokenDecimals: decimals,
    guardianUrl: guardian, rpcUrl: rpc,
    proverUrl: endpoint(proverUrl, network), noteTransportUrl: noteTransportUrl === undefined ? undefined : endpoint(transport, network),
  });
}
