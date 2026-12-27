import type { Address, Chain, Hex, Transport } from 'viem';

/** One immutable deployment, in the receive direction. Amounts are integer base units. */
export interface FundingRoute {
  readonly id: string;
  readonly provider: 'xreserve' | 'agglayer' | 'epoch';
  readonly chain: Chain;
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
}

export interface FundingCall {
  chainId: number;
  from: Address;
  to: Address;
  data: Hex;
  value: bigint;
}

export type FundingAction = 'approve' | 'reset' | 'deposit' | 'recover' | 'withdraw' | 'allocate' | 'disable' | 'resumeRecovery';
export type FundingSubmission = {
  signal: AbortSignal;
  /** Compare and replace one record under a host storage lock. */
  save: (next: FundingRecord, previous: FundingRecord) => Promise<void>;
  prepareWallet: (sender: Address, signal: AbortSignal, call: FundingCall) => Promise<void>;
  send: (call: FundingCall, signal: AbortSignal, beforeBroadcast: (hash: Hex) => Promise<void>) => Promise<Hex>;
};

export type ProviderStatus = {
  transfer: FundingRecord;
  step: FundingAction | 'pending' | 'expired' | 'reverted' | 'refunded' | 'settled' | 'delivered';
  /** Host-visible text must never include raw provider errors. */
  message: string;
  /** Human-readable fee and expiry terms from the verified quote. */
  details?: readonly { label: string; value: string }[];
  sourceHash?: Hex;
  approvalHash?: Hex;
  midenTxId?: Hex;
  recoverHash?: boolean;
  /** Only set for an exact, included note. Provider settlement alone is insufficient. */
  noteId?: Hex;
  block?: number;
};

export interface FundingServices {
  /** Disable event discovery if an identical Arc deposit could belong to another attempt. */
  discoverArcDeposits?: boolean;
  transport?: (chain: Chain) => Transport;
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
