import { isAddress, isHex, type TypedDataDefinition } from 'viem';
import { bindProvider, rpcCode } from './evm/provider.ts';
import type { EvmSignerSession, EvmWallet, ProviderWallet, TypedDataWallet } from './evm/types.ts';
import { whileActive } from './lifetime.ts';
import { WalletRequestError } from './miden/errors.ts';
import { connectGuardianSigner } from './signer.ts';

export type { Eip1193Provider, EvmSignerSession, EvmWallet, SignTypedData } from './evm/types.ts';

export function fromEip1193({ address, provider }: ProviderWallet): EvmWallet {
  if (!isAddress(address)) throw new Error('Invalid EVM address.');
  return { address, provider };
}

export function fromTypedDataSigner({ address, signTypedData, assertActive, subscribeDisconnect }: TypedDataWallet): EvmWallet {
  if (!isAddress(address)) throw new Error('Invalid EVM address.');
  return { address, signTypedData, assertActive, subscribeDisconnect };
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
