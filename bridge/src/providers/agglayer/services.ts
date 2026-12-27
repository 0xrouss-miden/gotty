import type { Address, Hex } from 'viem';
import { captureServices } from '../../core/services.ts';
import type { FundingServices } from '../../core/types.ts';

export interface AgglayerExit {
  token: Address;
  amount: bigint;
  destination: Address;
  metadata: Hex;
  count: number;
  recipient: Hex;
  faucetId: Hex;
  output: bigint;
}

export type AgglayerScan = { from: number; noteId?: Hex; block?: number };

export interface AgglayerServices extends FundingServices {
  getHeight?: () => Promise<number>;
  scan?: (exit: AgglayerExit, from: number, signal: AbortSignal) => Promise<AgglayerScan>;
}

export function captureAgglayerServices(host: AgglayerServices): AgglayerServices {
  return { ...captureServices(host), getHeight: host.getHeight?.bind(host), scan: host.scan?.bind(host) };
}
