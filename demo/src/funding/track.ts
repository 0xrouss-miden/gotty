import { BridgeError, createArcBridge, parseArcTransfer, type ArcStatus, type ArcTransfer } from '@gotty/bridge';
import type { MidenSession, ProvingMode, Receipt } from '@gotty/miden';
import { isIncludedReceipt } from '@gotty/miden/operations';
import type { Hex } from 'viem';
import { midenConfig } from '../config.ts';
import { savedExecution } from '../ui/operation-journal.tsx';
import { fundingKey, indexDelivery, releaseClaim, savedClaim, savedDelivery, saveFunding } from './record.ts';

export const bridge = createArcBridge({ midenRpcUrl: midenConfig.rpcUrl });
export type FundingStatus = ArcStatus | { step: 'unverified'; transfer: ArcTransfer } | {
  transfer: ArcTransfer;
  noteId: Hex;
  block: number;
  step: 'claiming' | 'claimed' | 'expired' | 'replaced';
  receipt?: Required<Receipt>;
};

export function loadFunding(sender: string, recipient: string) {
  const raw = localStorage.getItem(fundingKey(sender, recipient));
  return raw === null ? undefined : parseArcTransfer(JSON.parse(raw), { sender, recipient });
}

export async function trackFunding(wallet: MidenSession<ProvingMode>, transfer: ArcTransfer,
  signal: AbortSignal, recoveredHash?: Hex): Promise<FundingStatus> {
  const key = fundingKey(transfer.sender, wallet.id);
  const cached = savedDelivery(key, transfer);
  const existing = cached && savedClaim(key, cached.noteId, wallet.id);
  const status = cached && existing ? cached : await bridge.check(transfer, signal, recoveredHash);
  if (status.transfer.deposit?.hash !== transfer.deposit?.hash || status.transfer.approval?.hash !== transfer.approval?.hash) {
    await saveFunding(key, status.transfer, transfer);
  }
  signal.throwIfAborted();
  if (status.step !== 'delivered') return status;
  if (!existing) await indexDelivery(key, status);
  const reservation = existing ?? savedClaim(key, status.noteId, wallet.id);
  if (!reservation) return status;
  signal.throwIfAborted();
  const operation = savedExecution(reservation);
  const result = await wallet.getOperationStatus(operation);
  signal.throwIfAborted();
  if (result.status === 'confirmed' && isIncludedReceipt(operation, result.receipt)) {
    return { ...status, step: 'claimed', receipt: result.receipt };
  }
  if (result.status === 'expired' || result.status === 'replaced') return { ...status, step: result.status };
  return { ...status, step: 'claiming' };
}

export async function reopenClaim(wallet: MidenSession<ProvingMode>, transfer: ArcTransfer, noteId: Hex, signal: AbortSignal) {
  const key = fundingKey(transfer.sender, wallet.id);
  const original = savedClaim(key, noteId, wallet.id);
  if (!original) throw new BridgeError('Check the current claim again.');
  const result = await wallet.getOperationStatus(savedExecution(original));
  signal.throwIfAborted();
  if (result.status !== 'expired' && result.status !== 'replaced') throw new BridgeError('Check the original claim before continuing.');
  const delivery = await bridge.check(transfer, signal);
  if (delivery.step !== 'delivered' || delivery.noteId !== noteId) throw new BridgeError('Check the original deposit again.');
  await releaseClaim(key, noteId, original);
  signal.throwIfAborted();
}
