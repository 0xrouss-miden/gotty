// Funding calls Dynamic directly. Follow viem wrappers across package copies
// without treating a timeout or cancellation as a wallet decision.
export function walletErrorCode(error: unknown, mobileMetaMask = false): number | undefined {
  for (let depth = 0; depth < 8 && error && typeof error === 'object'; depth++) {
    const name = 'name' in error ? error.name : undefined;
    if (name === 'AbortError') return;
    const cause = 'cause' in error ? error.cause : undefined;
    if ('code' in error) {
      const { code } = error;
      if (typeof code !== 'number') return;
      // MetaMask Connect wraps the original wallet code in RPCInvokeMethodErr.
      if (mobileMetaMask && code === 53 && 'rpcCode' in error && typeof error.rpcCode === 'number') return error.rpcCode;
      // viem maps both 4001 and 5000 to 4001. Only WalletConnect can
      // treat the original 5000 as a definite refusal.
      const wrapper = (code === -1 && name === 'UnknownRpcError') ||
        (code === -32603 && name === 'InternalRpcError') ||
        (code === 4001 && name === 'UserRejectedRequestError' &&
          cause && typeof cause === 'object' && 'code' in cause && typeof cause.code === 'number');
      if (!wrapper) return code;
    }
    error = cause;
  }
}
