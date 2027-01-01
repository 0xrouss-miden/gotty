import { isAddress, isHex, type TypedDataDefinition } from 'viem';
import { bindProvider, rpcCode, walletRequestError } from './evm/provider.ts';
import { reportsPrompt, type PromptCheck, WalletPromptRefusedError } from './evm/prompt.ts';
import type { EvmSignerSession, EvmWallet, ProviderWallet, TypedDataWallet } from './evm/types.ts';
import { whileActive } from './lifetime.ts';
import { WalletRequestError } from './miden/errors.ts';

export type { Eip1193Provider, EvmSignerSession, EvmWallet, SignTypedData } from './evm/types.ts';

// Keep checkpoint failures out of both the connector's and the SDK's wallet error handling.
class PromptCheckError extends Error {
  readonly reason: unknown;
  constructor(reason: unknown) {
    super('Could not verify the payment before signing.');
    this.reason = reason;
  }
}

export function fromEip1193({ address, provider }: ProviderWallet): EvmWallet {
  if (!isAddress(address)) throw new Error('Invalid EVM address.');
  return { address, provider };
}

export function fromTypedDataSigner(wallet: TypedDataWallet): EvmWallet {
  const { address, signTypedData, assertActive, subscribeDisconnect } = wallet;
  if (!isAddress(address)) throw new Error('Invalid EVM address.');
  return {
    address, signTypedData: signTypedData.bind(wallet),
    assertActive: assertActive?.bind(wallet), subscribeDisconnect: subscribeDisconnect?.bind(wallet),
  };
}

/** Bind a Guardian signer to the lifetime of the host app's selected wallet. */
export async function connectEvmSigner({ wallet, signal: hostSignal }: { wallet: EvmWallet; signal: AbortSignal }): Promise<EvmSignerSession> {
  return bindEvmWallet(wallet, hostSignal);
}

/** An adapter may be updated in place while the host is reconnecting or awaiting consent. */
export function walletSelection(wallet: EvmWallet) {
  const { address } = wallet;
  const connector = () => 'provider' in wallet ? wallet.provider : wallet.signTypedData;
  const selected = connector();
  return () => wallet.address === address && connector() === selected;
}

export async function bindEvmWallet(wallet: EvmWallet, hostSignal: AbortSignal, publicKey?: string, forgetInvalidKey?: () => void,
  selected = walletSelection(wallet), beforeDiscovery?: (signal: AbortSignal) => Promise<unknown>):
  Promise<EvmSignerSession & { signer: { readonly publicKey: string }; checkWallet(): Promise<void> }> {
  const lifetime = new AbortController();
  const signal = AbortSignal.any([hostSignal, lifetime.signal]);
  function assertActive() {
    signal.throwIfAborted();
    if (!selected()) { disconnect(); throw signal.reason; }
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
    const reportsOwnPrompt = 'signTypedData' in wallet && reportsPrompt.has(wallet.signTypedData);
    const sign = 'provider' in wallet
      ? bindProvider(wallet, signal, disconnect, assertActive)
      : async (data: TypedDataDefinition, active: AbortSignal, beforePrompt?: PromptCheck) => {
        if (beforePrompt) await beforePrompt();
        active.throwIfAborted();
        assertActive();
        const request = wallet.signTypedData;
        if (!reportsOwnPrompt) beforePrompt?.onPrompt?.();
        return request.call(wallet, data, active, beforePrompt);
      };
    const signTypedData = async (data: TypedDataDefinition, operation?: AbortSignal, beforePrompt?: PromptCheck) => {
      const active = operation ? AbortSignal.any([signal, operation]) : signal;
      const check: PromptCheck | undefined = beforePrompt && (async () => {
        try { await beforePrompt(); }
        catch (error) {
          if (!(error instanceof WalletRequestError) && rpcCode(error) === undefined) throw error;
          throw new PromptCheckError(error);
        }
      });
      if (check) check.onPrompt = beforePrompt?.onPrompt;
      try {
        const signature = await whileActive(active, () => sign(data, active, check));
        if (!isHex(signature)) throw new Error('The wallet returned an invalid EIP-712 signature.');
        return signature;
      } catch (error) {
        active.throwIfAborted();
        if (error instanceof PromptCheckError) throw error.reason;
        // A host can forward another connector's refusal after an earlier
        // request lost its reply. Only normalize a direct wallet decision.
        if (error instanceof WalletRequestError && !reportsOwnPrompt) throw error;
        const code = rpcCode(error);
        if (code === 4900) {
          disconnect();
          throw signal.reason;
        }
        const failure = walletRequestError(error, code);
        if (check?.onPrompt && failure instanceof WalletRequestError && failure.code === 'wallet_request_rejected') {
          throw new WalletPromptRefusedError(failure);
        }
        throw failure;
      }
    };
    const checkWallet = async () => {
      assertActive();
      if ('checkAuthorized' in sign) await sign.checkAuthorized(signal);
      else if ('checkConnection' in wallet && typeof wallet.checkConnection === 'function') await wallet.checkConnection(signal);
      assertActive();
    };
    if (publicKey) await whileActive(signal, checkWallet);
    else if (beforeDiscovery) {
      await whileActive(signal, () => beforeDiscovery(signal));
      assertActive();
    }
    const signer = await whileActive(signal, async () => {
      const { address } = wallet;
      const { bindGuardianSigner } = await import('./evm/guardian.ts');
      return bindGuardianSigner(address, signTypedData, assertActive, publicKey, forgetInvalidKey);
    });
    assertActive();
    reportsPrompt.add(signer.signCommitmentWithSignal);
    return { signer, signal, assertActive, checkWallet, close };
  } catch (error) {
    close();
    throw error;
  }
}
