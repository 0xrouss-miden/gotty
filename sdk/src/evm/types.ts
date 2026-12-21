import type { Signer } from '@openzeppelin/guardian-client';
import type { Address, Hex, TypedDataDefinition } from 'viem';

export type SignTypedData = (data: TypedDataDefinition) => Promise<Hex>;

export type ReconnectOptions = { profile: string; session?: string };

export type WalletRequest =
  | { method: 'eth_accounts' }
  | { method: 'eth_signTypedData_v4'; params: [Address, string] };

export interface Eip1193Provider {
  request(args: WalletRequest): Promise<unknown>;
  on?(event: 'accountsChanged', listener: (accounts: string[]) => void): unknown;
  on?(event: 'disconnect', listener: () => void): unknown;
  removeListener?(event: 'accountsChanged', listener: (accounts: string[]) => void): unknown;
  removeListener?(event: 'disconnect', listener: () => void): unknown;
}

export type ProviderWallet = Readonly<{ address: Address; provider: Eip1193Provider }>;
export type TypedDataWallet = Readonly<{
  address: Address;
  signTypedData: (data: TypedDataDefinition, signal: AbortSignal, beforePrompt?: () => Promise<void>) => Promise<string>;
  assertActive?: () => void;
  subscribeDisconnect?: (disconnect: () => void) => () => void;
}>;
export type EvmWallet = ProviderWallet | TypedDataWallet;

export interface EvmSignerSession {
  readonly signer: Signer & { readonly address: string };
  readonly signal: AbortSignal;
  assertActive(): void;
  close(): void;
}
