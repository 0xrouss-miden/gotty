import type { MidenNetworkName } from '../miden/deployment.ts';
import { networkAddressHex } from '../miden/asset-metadata.ts';
import { PaymentHostError } from './protocol.ts';

/** Normalize a hex ID or a routable address in one explicitly selected network. */
export function accountIdHex(address: string, network: MidenNetworkName): string {
  const id = networkAddressHex(address, network);
  if (id) return id;
  throw new PaymentHostError('invalid_request');
}

export function toTestnetAccountId(address: string): string {
  return accountIdHex(address, 'testnet');
}
