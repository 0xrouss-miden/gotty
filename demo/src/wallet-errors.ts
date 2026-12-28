// viem reports both 4001 and 5000 as a refusal. Keep the provider's code
// so only a WalletConnect session can treat 5000 as a definite refusal.
export function walletErrorCode(error: unknown): number | undefined {
  for (let depth = 0; depth < 8 && error && typeof error === 'object' && 'code' in error; depth++) {
    if (typeof error.code !== 'number') return;
    if (error.code !== 4001 || !('name' in error) || error.name !== 'UserRejectedRequestError') return error.code;
    const inner = 'cause' in error ? error.cause : undefined;
    if (!inner || typeof inner !== 'object' || !('code' in inner) || typeof inner.code !== 'number') return error.code;
    error = inner;
  }
}
