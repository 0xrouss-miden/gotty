// These errors can occur before connectMiden loads the session. Keep them
// separate so the other error classes can load with the wallet.
export class PilotError extends Error {}

export class LocalProverUnavailableError extends PilotError {
  readonly code = 'local_prover_unavailable';

  constructor() {
    super('Local proving requires a browser with Web Worker support and access to the proof worker and its WebAssembly.');
    this.name = 'LocalProverUnavailableError';
  }
}

export class WalletRequestError extends PilotError {
  readonly code: 'wallet_request_rejected' | 'wallet_method_unsupported';
  readonly providerCode: number | string;

  constructor(code: WalletRequestError['code'], providerCode: number | string, cause: unknown) {
    super(code === 'wallet_request_rejected'
      ? 'Wallet request canceled.'
      : 'This wallet does not support a required RPC method.', { cause });
    this.name = 'WalletRequestError';
    this.code = code;
    this.providerCode = providerCode;
  }
}
