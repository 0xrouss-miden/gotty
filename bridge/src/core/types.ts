import type { Address, Chain, Hex, Transport } from 'viem';

/** Network settings, quote terms and wallet plans contain nested records and arrays. */
export type Frozen<T> = T extends (...args: never[]) => unknown ? T
  : T extends object ? { readonly [K in keyof T]: Frozen<T[K]> } : T;

// viem accepts a mutable tuple for this optional hook. Preserve its type
// so the pinned settings can still be passed directly to a viem client.
export type FundingChain = Frozen<Omit<Chain, 'prepareTransactionRequest'>> & Readonly<Pick<Chain, 'prepareTransactionRequest'>>;

/** One immutable deployment, in the receive direction. Amounts are integer base units. */
export interface FundingRoute {
  readonly id: string;
  readonly provider: 'xreserve' | 'agglayer' | 'epoch';
  readonly chain: FundingChain;
  readonly symbol: string;
  readonly decimals: number;
  readonly token?: Address;
  readonly faucetId: Hex;
  readonly destinationSymbol: string;
  readonly destinationDecimals: number;
}

export type FundingOwner = { sender: string; recipient: string };
export type FundingRequest = FundingOwner & { route: string; amount: bigint };
export interface FundingRecord {
  readonly route: string;
  readonly sender: Address;
  readonly recipient: Hex;
  readonly amount: string;
  /** Quoted destination base units, before any Miden claim fee. */
  readonly output: string;
  /** Provider-specific JSON, interpreted only by the selected adapter. */
  readonly state: unknown;
}
/** Local checkpoints only. Confirm delivery with check() before offering a claim. */
export interface FundingEvidence {
  readonly depositAttempted: boolean;
  readonly sourceHash?: Hex;
  readonly approvalHash?: Hex;
  /** Additional Circle forwarding fee in source base units, excluding gas. */
  readonly forwardingFee?: string;
  /** Display terms from the saved quote, available even when a status read fails. */
  readonly details?: readonly { label: string; value: string }[];
}

export interface FundingCall {
  readonly chainId: number;
  readonly from: Address;
  readonly to: Address;
  readonly data: Hex;
  readonly value: bigint;
}

export type FundingAction = 'approve' | 'reset' | 'deposit' | 'recover' | 'withdraw' | 'allocate' | 'disable' | 'resumeRecovery';

/** Call checkDeadline?.() after waiting for user input and before opening
 * another prompt, including a network switch or signing verification. */
export type WalletPreparation<Call> = (sender: Address, signal: AbortSignal, call: Call,
  checkDeadline?: () => void) => Promise<void>;

/** After any asynchronous wallet checks, call checkDeadline?.() immediately
 * before requesting a transaction. Local signers must await beforeBroadcast
 * with the signed transaction hash before sending the bytes. */
export type WalletSend<Call, Hash extends string = Hex> = (call: Call, signal: AbortSignal,
  beforeBroadcast: (hash: Hash) => Promise<void>, checkDeadline?: () => void) => Promise<Hash>;

export type FundingSubmission = {
  signal: AbortSignal;
  /** Compare and replace one record under a host storage lock. */
  save: (next: FundingRecord, previous: FundingRecord) => Promise<void>;
  prepareWallet: WalletPreparation<FundingCall>;
  send: WalletSend<FundingCall>;
};

export type ProviderStatus = {
  transfer: FundingRecord;
  /** Host-visible text must never include raw provider errors. */
  message: string;
  /** Human-readable fee and expiry terms from the verified quote. */
  details?: FundingEvidence['details'];
  sourceHash?: Hex;
  approvalHash?: Hex;
  recoverHash?: boolean;
} & (
  | { step: FundingAction | 'pending' | 'expired' | 'reverted' | 'refunded'; noteId?: never; block?: never; midenTxId?: never }
  | { step: 'settled'; midenTxId: Hex; noteId?: never; block?: never }
  /** Only an exact, included note establishes delivery. */
  | { step: 'delivered'; noteId: Hex; block: number; midenTxId?: never }
);

export interface FundingServices {
  /** Disable event discovery if an identical Arc deposit could belong to another attempt. */
  discoverArcDeposits?: boolean;
  transport?: (chain: FundingChain) => Transport;
  midenRpcUrl?: string;
  getNoteBlock?: (noteId: Hex, signal: AbortSignal) => Promise<number | undefined>;
  fetch?: typeof fetch;
}

export interface FundingProvider {
  routes: readonly FundingRoute[];
  quote(input: FundingRequest, signal: AbortSignal): Promise<FundingRecord>;
  parse(value: unknown, owner: FundingOwner): FundingRecord;
  /** Read a validated checkpoint without making any network or wallet requests. */
  evidence(transfer: FundingRecord): FundingEvidence;
  /** Read only. The caller must persist a changed transfer using compare-and-replace. */
  check(transfer: FundingRecord, signal: AbortSignal, recoveredHash?: Hex): Promise<ProviderStatus>;
  submit(transfer: FundingRecord, action: FundingAction, options: FundingSubmission): Promise<FundingRecord>;
}
