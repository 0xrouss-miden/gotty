import { BridgeError, fundingProvider, type FundingRecord, type ProviderStatus } from '@gotty/bridge';
import type { MidenSession, ProvingMode, Receipt } from '@gotty/miden';
import { isIncludedReceipt } from '@gotty/miden/operations';
import type { Hex } from 'viem';
import { midenConfig } from '../config.ts';
import { savedExecution } from '../ui/operation-journal.tsx';
import { fundingKey, indexDelivery, releaseClaim, savedClaim, savedDelivery, saveFunding, type Delivery } from './record.ts';

export const providerFor = (id: string) => fundingProvider(id, { midenRpcUrl: midenConfig.rpcUrl });
export type FundingStatus = Omit<ProviderStatus, 'step'> & {
  step: ProviderStatus['step'] | 'unverified' | 'claiming' | 'claimed' | 'claimExpired' | 'replaced';
  receipt?: Required<Receipt>;
};

export async function loadFunding(sender: string, recipient: string) {
  const raw = localStorage.getItem(fundingKey(sender, recipient));
  if (raw === null) return;
  const input = JSON.parse(raw);
  return (await providerFor(input.route)).parse(input, { sender, recipient });
}

export function evidence(transfer: FundingRecord) {
  // For offline display only. Never use these hints to advance a transfer.
  const state = transfer.state as {
    action?: string; hash?: Hex; deposit?: { hash?: Hex }; approval?: { hash?: Hex }; approve?: { hash?: Hex };
  } | null;
  const valid = (value?: Hex) => value && /^0x[0-9a-f]{64}$/i.test(value) ? value : undefined;
  return {
    sourceHash: valid(state?.action === 'deposit' ? state.hash : state?.deposit?.hash),
    approvalHash: valid(state?.action && state.action !== 'deposit' ? state.hash : (state?.approval ?? state?.approve)?.hash),
  };
}

function delivered(status: ProviderStatus): status is Delivery {
  return status.step === 'delivered' && !!status.noteId && /^0x[0-9a-f]{64}$/.test(status.noteId) &&
    status.block !== undefined && Number.isSafeInteger(status.block) && status.block >= 0 && status.block <= 0xffffffff;
}

export async function trackFunding(wallet: MidenSession<ProvingMode>, transfer: FundingRecord,
  signal: AbortSignal, recoveredHash?: Hex): Promise<FundingStatus> {
  const key = fundingKey(transfer.sender, wallet.id);
  const cached = savedDelivery(key, transfer);
  const existing = cached && savedClaim(key, cached.noteId, wallet.id);
  const status = cached && existing ? { ...cached, ...evidence(transfer) }
    : await (await providerFor(transfer.route)).check(transfer, signal, recoveredHash);
  signal.throwIfAborted();
  if (JSON.stringify(status.transfer) !== JSON.stringify(transfer)) await saveFunding(key, status.transfer, transfer);
  signal.throwIfAborted();
  if (status.step !== 'delivered') return status;
  if (!delivered(status)) throw new BridgeError('Missing Miden inclusion evidence.');
  if (!existing) await indexDelivery(key, status);
  const reservation = existing ?? savedClaim(key, status.noteId, wallet.id);
  if (!reservation) return status;
  signal.throwIfAborted();
  const operation = savedExecution(reservation);
  const result = await wallet.getOperationStatus(operation);
  signal.throwIfAborted();
  if (result.status === 'confirmed' && isIncludedReceipt(operation, result.receipt)) {
    return { ...status, step: 'claimed', message: 'Your Miden claim is confirmed.', receipt: result.receipt };
  }
  if (result.status === 'expired' || result.status === 'replaced') {
    return { ...status, step: result.status === 'expired' ? 'claimExpired' : 'replaced',
      message: 'The previous claim expired or was replaced. Check your notes before reviewing a new claim.' };
  }
  return { ...status, step: 'claiming', message: 'Checking the original claim. An exact transaction and block are required.' };
}

export async function reopenClaim(wallet: MidenSession<ProvingMode>, transfer: FundingRecord, noteId: Hex, signal: AbortSignal) {
  const key = fundingKey(transfer.sender, wallet.id);
  const original = savedClaim(key, noteId, wallet.id);
  if (!original) throw new BridgeError('Check the current claim again.');
  const result = await wallet.getOperationStatus(savedExecution(original));
  signal.throwIfAborted();
  if (result.status !== 'expired' && result.status !== 'replaced') throw new BridgeError('Check the original claim before continuing.');
  const delivery = await (await providerFor(transfer.route)).check(transfer, signal);
  if (!delivered(delivery) || delivery.noteId !== noteId) throw new BridgeError('Check the original deposit again.');
  await releaseClaim(key, noteId, original);
  signal.throwIfAborted();
}
