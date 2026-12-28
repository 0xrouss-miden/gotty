import type { TypedDataDefinition } from 'viem';
import { PilotError, WalletRequestError } from '../miden/errors.ts';
import { failWalletPreparation, type PromptCheck, WalletPreparationError } from './prompt.ts';
import type { ProviderWallet, WalletRequest } from './types.ts';

// A read can be refused even after signing. It says nothing about the spending decision.
export class AccountReadError extends PilotError {
  constructor(wallet: 'wallet' | 'Dynamic wallet', cause: unknown) {
    super(`Could not read the accounts connected to your ${wallet}. Check the status of any pending request before signing again.`, { cause });
  }
}

// viem and other hosts may wrap a provider error in one or more Error.cause records.
export function rpcCode(error: unknown, mobileMetaMask = false): number | 'ACTION_REJECTED' | undefined {
  let cause = error;
  for (let depth = 0; depth < 8 && typeof cause === 'object' && cause !== null; depth++) {
    const name = 'name' in cause ? cause.name : undefined;
    if (cause instanceof AccountReadError || cause instanceof WalletPreparationError ||
        cause instanceof WalletRequestError || name === 'AbortError') return;
    const inner = 'cause' in cause ? cause.cause : undefined;
    if ('code' in cause) {
      const { code } = cause;
      if (typeof code === 'number') {
        // MetaMask Connect wraps the wallet's response in RPCInvokeMethodErr.
        if (mobileMetaMask && code === 53 && 'rpcCode' in cause && typeof cause.rpcCode === 'number') return cause.rpcCode;
        // viem maps both 4001 and 5000 to 4001. Only a WalletConnect
        // adapter can interpret the original 5000 as a refusal.
        const wrapper = (code === -1 && name === 'UnknownRpcError') ||
          (code === -32603 && name === 'InternalRpcError') ||
          (code === 4001 && name === 'UserRejectedRequestError' &&
            inner && typeof inner === 'object' && 'code' in inner && typeof inner.code === 'number');
        if (!wrapper) return code;
      }
      const info = 'info' in cause ? cause.info : undefined;
      const detail = typeof info === 'object' && info !== null && 'error' in info ? info.error : undefined;
      if (code === 'ACTION_REJECTED') {
        if (!('reason' in cause) || cause.reason !== 'rejected') return;
        return typeof detail === 'object' && detail !== null && 'code' in detail && detail.code === 4001
          ? 4001 : 'ACTION_REJECTED';
      }
      if ((code === 'UNKNOWN_ERROR' || code === 'UNSUPPORTED_OPERATION') && detail) {
        cause = detail;
        continue;
      }
    }
    cause = inner;
  }
}

export function walletRequestError(error: unknown, code: ReturnType<typeof rpcCode>) {
  if (code === 4001 || code === 'ACTION_REJECTED') return new WalletRequestError('wallet_request_rejected', code, error);
  if (code === 4200 || code === -32601) return new WalletRequestError('wallet_method_unsupported', code, error);
  return error;
}

export function bindProvider({ address, provider }: ProviderWallet, signal: AbortSignal, disconnect: () => void, assertActive: () => void) {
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
      // Some hosts have already normalized the provider's refusal.
      if (args.method === 'eth_accounts' && (code === 4001 || code === 'ACTION_REJECTED' ||
          (error instanceof WalletRequestError && error.code === 'wallet_request_rejected'))) {
        throw new AccountReadError('wallet', error);
      }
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
  const sign = async (data: TypedDataDefinition, active: AbortSignal, beforePrompt?: PromptCheck) => {
    await checkAuthorized(active).catch(beforePrompt && failWalletPreparation);
    if (beforePrompt) await beforePrompt();
    active.throwIfAborted();
    assertActive();
    beforePrompt?.onPrompt?.();
    const signature = await request({ method: 'eth_signTypedData_v4', params: [address, JSON.stringify(data)] }, active);
    await checkAuthorized(active);
    return signature;
  };
  return Object.assign(sign, { checkAuthorized });
}
