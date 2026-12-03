import type { Signer } from '@openzeppelin/guardian-client';
import { isAddress, isHex, type Address, type Hex, type TypedDataDefinition } from 'viem';
import { whileActive } from './lifetime.ts';
import { WalletRequestError } from './miden/errors.ts';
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
  signTypedData: (data: TypedDataDefinition, signal: AbortSignal, beforePrompt?: () => Promise<void>) => Promise<string>;
  assertActive?: () => void;
  subscribeDisconnect?: (disconnect: () => void) => () => void;
}>;
export type EvmWallet = ProviderWallet | TypedDataWallet;

export function fromEip1193({ address, provider }: ProviderWallet): EvmWallet {
  if (!isAddress(address)) throw new Error('Invalid EVM address.');
  return { address, provider };
}

export function fromTypedDataSigner({ address, signTypedData, assertActive, subscribeDisconnect }: TypedDataWallet): EvmWallet {
  if (!isAddress(address)) throw new Error('Invalid EVM address.');
  return { address, signTypedData, assertActive, subscribeDisconnect };
}

// viem and other hosts may wrap a provider error in one or more Error.cause records.
function rpcCode(error: unknown): number | 'ACTION_REJECTED' | undefined {
  let cause = error;
  for (let depth = 0; depth < 8 && typeof cause === 'object' && cause !== null; depth++) {
    if ('name' in cause && cause.name === 'AbortError') return;
    if ('code' in cause) {
      if (typeof cause.code === 'number') return cause.code;
      const info = 'info' in cause ? cause.info : undefined;
      const detail = typeof info === 'object' && info !== null && 'error' in info ? info.error : undefined;
      if (cause.code === 'ACTION_REJECTED') {
        if (!('reason' in cause) || cause.reason !== 'rejected') return;
        return typeof detail === 'object' && detail !== null && 'code' in detail && detail.code === 4001
          ? 4001 : 'ACTION_REJECTED';
      }
      if ((cause.code === 'UNKNOWN_ERROR' || cause.code === 'UNSUPPORTED_OPERATION') && detail) {
        cause = detail;
        continue;
      }
    }
    cause = 'cause' in cause ? cause.cause : undefined;
  }
}

function bindProvider({ address, provider }: ProviderWallet, signal: AbortSignal, disconnect: () => void) {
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
  async function request(args: WalletRequest, active: AbortSignal) {
    try {
      return await provider.request(args);
    } catch (error) {
      active.throwIfAborted();
      const code = rpcCode(error);
      if (code === 4900 || (code === 4100 && args.method === 'eth_accounts')) disconnect();
      signal.throwIfAborted();
      throw error;
    }
  }
  async function checkAuthorized(active: AbortSignal) {
    active.throwIfAborted();
    const accounts = await request({ method: 'eth_accounts' }, active);
    active.throwIfAborted();
    checkAccounts(accounts);
    active.throwIfAborted();
  }
  return async (data: TypedDataDefinition, active: AbortSignal, beforePrompt?: () => Promise<void>) => {
    await checkAuthorized(active);
    if (beforePrompt) await beforePrompt();
    active.throwIfAborted();
    const signature = await request({ method: 'eth_signTypedData_v4', params: [address, JSON.stringify(data)] }, active);
    await checkAuthorized(active);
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
  const disconnect = () => lifetime.abort(new DOMException('The connected wallet changed or disconnected.', 'AbortError'));
  assertActive();
  try {
    if ('signTypedData' in wallet && wallet.subscribeDisconnect) {
      const unsubscribe = wallet.subscribeDisconnect(disconnect);
      if (signal.aborted) unsubscribe();
      else signal.addEventListener('abort', unsubscribe, { once: true });
      signal.throwIfAborted();
    }
    const sign = 'provider' in wallet
      ? bindProvider(wallet, signal, disconnect)
      : async (data: TypedDataDefinition, active: AbortSignal, beforePrompt?: () => Promise<void>) => {
        if (beforePrompt) await beforePrompt();
        active.throwIfAborted();
        assertActive();
        return wallet.signTypedData(data, active, beforePrompt);
      };
    const signTypedData = async (data: TypedDataDefinition, operation?: AbortSignal, beforePrompt?: () => Promise<void>) => {
      const active = operation ? AbortSignal.any([signal, operation]) : signal;
      try {
        const signature = await whileActive(active, () => sign(data, active, beforePrompt));
        if (!isHex(signature)) throw new Error('The wallet returned an invalid EIP-712 signature.');
        return signature;
      } catch (error) {
        active.throwIfAborted();
        if (error instanceof WalletRequestError) throw error;
        const code = rpcCode(error);
        if (code === 4900) {
          disconnect();
          throw signal.reason;
        }
        if (code === 4001 || code === 'ACTION_REJECTED') throw new WalletRequestError('wallet_request_rejected', code, error);
        if (code === 4200 || code === -32601) throw new WalletRequestError('wallet_method_unsupported', code, error);
        throw error;
      }
    };
    const signer = await whileActive(signal, () => connectGuardianSigner(wallet.address, signTypedData, assertActive));
    assertActive();
    return { signer, signal, assertActive, close };
  } catch (error) {
    close();
    throw error;
  }
}
