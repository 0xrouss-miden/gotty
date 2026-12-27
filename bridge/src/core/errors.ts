export class BridgeError extends Error {}

/** Only throw this when the wallet definitely did not dispatch the transaction. */
export class WalletRequestDeclinedError extends BridgeError {}
