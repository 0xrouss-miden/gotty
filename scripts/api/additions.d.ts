// Public names reviewed and added since dev.1. They merge into the reference modules,
// so verify.mjs fixes their shape too and still rejects every other new export.

declare module '@gotty/previous/miden/errors' {
  export class InsufficientBalanceError extends PilotError {
      readonly code = "insufficient_balance";
      readonly reason: 'asset' | 'fee';
      constructor(reason: InsufficientBalanceError['reason'], message: string, cause?: unknown);
  }
}

declare module '@gotty/previous/miden' {
  export { InsufficientBalanceError } from "@gotty/previous/miden/errors";
}

declare module '@gotty/previous' {
  export { InsufficientBalanceError } from "@gotty/previous/miden/errors";
}
