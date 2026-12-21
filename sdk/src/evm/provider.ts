import type { TypedDataDefinition } from 'viem';
import type { ProviderWallet, WalletRequest } from './types.ts';

// viem and other hosts may wrap a provider error in one or more Error.cause records.
export function rpcCode(error: unknown): number | 'ACTION_REJECTED' | undefined {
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

export function bindProvider({ address, provider }: ProviderWallet, signal: AbortSignal, disconnect: () => void) {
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
  const sign = async (data: TypedDataDefinition, active: AbortSignal, beforePrompt?: () => Promise<void>) => {
    await checkAuthorized(active);
    if (beforePrompt) await beforePrompt();
    active.throwIfAborted();
    const signature = await request({ method: 'eth_signTypedData_v4', params: [address, JSON.stringify(data)] }, active);
    await checkAuthorized(active);
    return signature;
  };
  return Object.assign(sign, { checkAuthorized });
}
