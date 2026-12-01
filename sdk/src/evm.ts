import type { Signer } from '@openzeppelin/guardian-client';
import { isAddress, isHex, type Address, type Hex, type TypedDataDefinition } from 'viem';
import { whileActive } from './lifetime.ts';
import { connectGuardianSigner } from './signer.ts';

export type SignTypedData = (data: TypedDataDefinition) => Promise<Hex>;

type WalletRequest =
  | { method: 'eth_accounts' }
  | { method: 'eth_signTypedData_v4'; params: [Address, string] };

export interface Eip1193Provider {
  request(args: WalletRequest): Promise<unknown>;
  on?(event: 'accountsChanged', listener: (accounts: string[]) => void): unknown;
  on?(event: 'disconnect', listener: () => void): unknown;
  removeListener?(event: 'accountsChanged', listener: (accounts: string[]) => void): unknown;
  removeListener?(event: 'disconnect', listener: () => void): unknown;
}

type ProviderWallet = Readonly<{ address: Address; provider: Eip1193Provider }>;
type TypedDataWallet = Readonly<{
  address: Address;
  signTypedData: (data: TypedDataDefinition, signal: AbortSignal) => Promise<Hex>;
  assertActive?: () => void;
}>;
export type EvmWallet = ProviderWallet | TypedDataWallet;

export function fromEip1193({ address, provider }: ProviderWallet): EvmWallet {
  if (!isAddress(address)) throw new Error('Invalid EVM address.');
  return { address, provider };
}

export function fromTypedDataSigner({ address, signTypedData, assertActive }: TypedDataWallet): EvmWallet {
  if (!isAddress(address)) throw new Error('Invalid EVM address.');
  return { address, signTypedData, assertActive };
}

function bindProvider({ address, provider }: ProviderWallet, signal: AbortSignal, disconnect: () => void): TypedDataWallet['signTypedData'] {
  let primary: string | undefined;
  // The host may have selected any exposed account, including a non-primary one.
  function checkAccounts(accounts: unknown) {
    if (!Array.isArray(accounts) || !accounts.every(account => typeof account === 'string') ||
      !accounts.some(account => account.toLowerCase() === address.toLowerCase())) {
      disconnect();
      return;
    }
    const first = accounts[0].toLowerCase();
    if (primary !== undefined && first !== primary) disconnect();
    primary = first;
  }
  const remove = provider.removeListener?.bind(provider);
  if (provider.on && remove) {
    const unsubscribe = () => {
      remove('accountsChanged', checkAccounts);
      remove('disconnect', disconnect);
    };
    signal.addEventListener('abort', unsubscribe, { once: true });
    provider.on('accountsChanged', checkAccounts);
    if (!signal.aborted) provider.on('disconnect', disconnect);
  }
  async function request(args: WalletRequest) {
    try {
      return await provider.request(args);
    } catch (error) {
      const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
      if (code === 4900 || (code === 4100 && args.method === 'eth_accounts')) disconnect();
      signal.throwIfAborted();
      throw error;
    }
  }
  async function checkAuthorized(active: AbortSignal) {
    active.throwIfAborted();
    checkAccounts(await request({ method: 'eth_accounts' }));
    active.throwIfAborted();
  }
  return async (data, active) => {
    await checkAuthorized(active);
    active.throwIfAborted();
    const signature = await request({ method: 'eth_signTypedData_v4', params: [address, JSON.stringify(data)] });
    await checkAuthorized(active);
    if (!isHex(signature)) throw new Error('The wallet returned an invalid EIP-712 signature.');
    return signature;
  };
}

export interface EvmSignerSession {
  readonly signer: Signer & { readonly address: string };
  readonly signal: AbortSignal;
  assertActive(): void;
  close(): void;
}

/** Bind a Guardian signer to the lifetime of the host app's selected wallet. */
export async function connectEvmSigner({ wallet, signal: hostSignal }: { wallet: EvmWallet; signal: AbortSignal }): Promise<EvmSignerSession> {
  const lifetime = new AbortController();
  const signal = AbortSignal.any([hostSignal, lifetime.signal]);
  function assertActive() {
    signal.throwIfAborted();
    if ('signTypedData' in wallet) {
      try { wallet.assertActive?.(); }
      catch (error) { lifetime.abort(error); throw error; }
    }
  }
  const close = () => lifetime.abort();
  assertActive();
  try {
    const sign = 'provider' in wallet
      ? bindProvider(wallet, signal, () => lifetime.abort(new DOMException('The connected wallet changed or disconnected.', 'AbortError')))
      : wallet.signTypedData.bind(wallet);
    const signTypedData = (data: TypedDataDefinition, operation?: AbortSignal) => {
      const active = operation ? AbortSignal.any([signal, operation]) : signal;
      return whileActive(active, () => sign(data, active));
    };
    const signer = await whileActive(signal, () => connectGuardianSigner(wallet.address, signTypedData, assertActive));
    assertActive();
    return { signer, signal, assertActive, close };
  } catch (error) {
    close();
    throw error;
  }
}
