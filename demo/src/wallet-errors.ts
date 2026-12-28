export const checkWalletRequest = 'Check the original request in your wallet before trying again.';

// Funding calls Dynamic directly. Follow viem wrappers across package copies
// without treating a timeout or cancellation as a wallet decision.
function walletResponse(error: unknown) {
  for (let depth = 0; depth < 8 && error && typeof error === 'object'; depth++) {
    const name = 'name' in error ? error.name : undefined;
    if (name === 'AbortError') return;
    const cause = 'cause' in error ? error.cause : undefined;
    if ('code' in error) {
      const { code } = error;
      if (typeof code !== 'number') return;
      // viem maps both 4001 and 5000 to 4001. Only WalletConnect can
      // treat the original 5000 as a definite refusal.
      const wrapper = (code === -1 && name === 'UnknownRpcError') ||
        (code === -32603 && name === 'InternalRpcError') ||
        (code === 4001 && name === 'UserRejectedRequestError' &&
          cause && typeof cause === 'object' && 'code' in cause && typeof cause.code === 'number');
      if (!wrapper) return { code, error };
    }
    error = cause;
  }
}

export function walletErrorCode(error: unknown, mobileMetaMask = false): number | undefined {
  const response = walletResponse(error);
  // MetaMask Connect wraps the original wallet code in RPCInvokeMethodErr.
  if (mobileMetaMask && response?.code === 53 && 'rpcCode' in response.error &&
      typeof response.error.rpcCode === 'number') return response.error.rpcCode;
  return response?.code;
}

// Injected wallets can nest 4902 inside a generic RPC error on network
// switch. An originalError field must never settle a transaction request.
export function isUnknownChain(error: unknown) {
  const response = walletResponse(error);
  if (response?.code === 4902) return true;
  if (response?.code !== -32603 || !('data' in response.error)) return false;
  const { data } = response.error;
  if (!data || typeof data !== 'object' || !('originalError' in data)) return false;
  const { originalError } = data;
  return !!originalError && typeof originalError === 'object' && 'code' in originalError && originalError.code === 4902;
}
