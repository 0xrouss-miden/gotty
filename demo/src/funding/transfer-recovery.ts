import { BridgeError, directArc, fundingProvider, fundingRoute, type ProviderStatus } from '@gotty/bridge';
import type { HistoryEntry, MidenSession, ProvingMode } from '@gotty/miden';
import { type IncludedReceipt, isIncludedReceipt } from '@gotty/miden/operations';
import type { Hex } from 'viem';
import { midenConfig } from '../config.ts';
import { savedExecution } from '../operation-store.ts';
import {
  canDiscoverArc, fundingKey, fundingStorageWarning, indexDelivery, readFunding, resumableArchives, savedDelivery,
  saveFunding, type ArchivedTransfer,
} from './transfer-journal.ts';
import { releaseClaim, savedClaim } from './claim-journal.ts';
import { checkClaim } from './claim-status.ts';
import { delivered, sameTransfer, type Delivery, type TransferSnapshot, type UnreadableTransfer } from './transfer-record.ts';

export const providerFor = (id: string, discoverArcDeposits = true) =>
  fundingProvider(id, { midenRpcUrl: midenConfig.rpcUrl, discoverArcDeposits });

export type FundingStatus = TransferSnapshot & Omit<ProviderStatus, 'step' | 'transfer'> & {
  step: ProviderStatus['step'] | 'unverified' | 'claiming' | 'claimed' | 'retryClaim' | 'inHistory';
  receipt?: IncludedReceipt;
};

function matchesClaim(entry: HistoryEntry, { transfer, noteId }: Pick<ProviderStatus, 'transfer' | 'noteId'>) {
  const { faucetId } = fundingRoute(transfer.route);
  return entry.status === 'canonical' && entry.inputNotes.some(note =>
    note.noteId === noteId && note.tag === 'p2id' && note.noteType === 'public' && note.assets.length === 1 &&
    note.assets[0].kind === 'fungible' && note.assets[0].assetId === faucetId && note.assets[0].amount === transfer.output);
}

export function withClaimHistory(tracked?: FundingStatus, history?: readonly HistoryEntry[]): FundingStatus | undefined {
  // Another host can claim the note without writing a local operation handle.
  // History can prevent a repeat prompt, but cannot supply a missing receipt.
  return tracked?.noteId && ['delivered', 'retryClaim'].includes(tracked.step) &&
    history?.some(entry => matchesClaim(entry, tracked))
    ? { ...tracked, step: 'inHistory' as const,
      message: 'Your Miden history shows this note was claimed. Check the transaction in the app that claimed it, then archive this transfer.' }
    : tracked;
}

export type FundingView = {
  status?: FundingStatus;
  unreadable?: UnreadableTransfer;
  archived?: ArchivedTransfer[];
  checkError?: string;
};

// Reopening, polling and account recovery never enter the wallet submission path.
export async function readFundingStatus(sender: string, wallet: MidenSession<ProvingMode>, signal: AbortSignal): Promise<FundingView> {
  let checkpoint: Awaited<ReturnType<typeof readFunding>>;
  try {
    checkpoint = await readFunding(sender, wallet.id);
    signal.throwIfAborted();
    if (!checkpoint) {
      const { items, unavailable } = await resumableArchives(sender, wallet.id);
      signal.throwIfAborted();
      return { archived: items, checkError: unavailable ? 'Could not load some archived deposits. Checking again…' : undefined };
    }
    if (!checkpoint.transfer) return {
      unreadable: checkpoint,
      checkError: 'This version cannot read this saved transfer. Keep the original transaction and check your wallet before funding again.',
    };
    return { status: await trackFunding(wallet, checkpoint, signal) };
  } catch (reason) {
    if (signal.aborted) return {};
    return {
      status: checkpoint?.transfer && { step: 'unverified', raw: checkpoint.raw, transfer: checkpoint.transfer,
        ...checkpoint.evidence, message: 'Showing your saved transfer.' },
      checkError: fundingStorageWarning(reason) ?? 'Could not verify the saved transfer. Keep the original transaction and check again.',
    };
  }
}

// A saved handle proves an account operation. Match its canonical input as
// well, so an unrelated receipt for the same account cannot close a deposit.
async function claimedNote(wallet: MidenSession<ProvingMode>, nonce: number, delivery: Delivery, signal: AbortSignal) {
  let cursor: string | undefined;
  const seen = new Set<string>();
  do {
    signal.throwIfAborted();
    const page = await wallet.getHistory({ limit: 50, cursor });
    signal.throwIfAborted();
    const entry = page.entries.find(row => row.nonce === nonce);
    if (entry) return matchesClaim(entry, delivery);
    if (!page.nextCursor || seen.has(page.nextCursor) || page.entries.some(row => row.nonce < nonce)) return false;
    seen.add(page.nextCursor);
    cursor = page.nextCursor;
  } while (cursor);
  return false;
}

export async function trackFunding(wallet: MidenSession<ProvingMode>, reviewed: TransferSnapshot,
  signal: AbortSignal, recoveredHash?: Hex): Promise<FundingStatus> {
  const { transfer } = reviewed;
  const key = fundingKey(transfer.sender, wallet.id);
  const cached = savedDelivery(key, transfer);
  const existing = cached && savedClaim(key, cached.noteId, wallet.id);
  const provider = await providerFor(transfer.route, transfer.route !== directArc.id || canDiscoverArc(key, transfer));
  const checked = cached && existing ? { ...cached, ...provider.evidence(transfer) }
    : await provider.check(transfer, signal, recoveredHash);
  signal.throwIfAborted();
  const snapshot = sameTransfer(checked.transfer, transfer) ? reviewed
    : await saveFunding(key, checked.transfer, reviewed, signal);
  const status = { ...checked, raw: snapshot.raw };
  signal.throwIfAborted();
  if (status.step !== 'delivered') return status;
  if (!delivered(status)) throw new BridgeError('Missing Miden inclusion evidence.');
  if (!existing) await indexDelivery(key, status, signal);
  const reservation = existing ?? savedClaim(key, status.noteId, wallet.id);
  if (!reservation) return status;
  signal.throwIfAborted();
  const operation = savedExecution(reservation.operation);
  const result = await checkClaim(wallet, transfer.sender, operation, signal);
  signal.throwIfAborted();
  if (result.status === 'confirmed' && isIncludedReceipt(operation, result.receipt)) {
    const verifying = { ...status, step: 'claiming' as const,
      message: 'Checking that the confirmed transaction claimed this exact deposit.' };
    if (result.receipt.block < status.block || !await claimedNote(wallet, operation.nonce, status, signal)) return verifying;
    // The local delivery index can locate an in-flight claim during an outage.
    // Re-establish the deposit-to-note link before allowing tracking to end.
    if (existing) {
      const current = await provider.check(transfer, signal).catch(() => undefined);
      signal.throwIfAborted();
      if (!current || !delivered(current) || current.noteId !== status.noteId || current.block !== status.block) {
        return { ...verifying, message: 'Claim included. Waiting to verify the original deposit with the bridge again.' };
      }
    }
    return { ...status, step: 'claimed', message: 'Your Miden claim is confirmed.', receipt: result.receipt };
  }
  if (result.status === 'reviewable') {
    const reason = result.reason === 'abandoned' ? 'Guardian confirmed abandonment of the previous claim.'
      : 'The previous claim expired or was replaced.';
    return { ...status, step: 'retryClaim', message: reason + ' Check your notes before reviewing a new claim.' };
  }
  return { ...status, step: 'claiming', message: operation.txId
    ? 'Checking the original claim. An exact transaction and block are required.'
    : 'Checking the original claim. No transaction ID was saved. Check Saved operations on this device for candidate recovery.' };
}

export async function reopenClaim(wallet: MidenSession<ProvingMode>, reviewed: TransferSnapshot, noteId: Hex, signal: AbortSignal) {
  const { transfer } = reviewed;
  const key = fundingKey(transfer.sender, wallet.id);
  const original = savedClaim(key, noteId, wallet.id);
  if (!original) throw new BridgeError('Check the current claim again.');
  const execution = savedExecution(original.operation);
  const result = await checkClaim(wallet, transfer.sender, execution, signal);
  signal.throwIfAborted();
  if (result.status !== 'reviewable') throw new BridgeError('Check the original claim before continuing.');
  const delivery = await (await providerFor(transfer.route)).check(transfer, signal);
  if (!delivered(delivery) || delivery.noteId !== noteId) throw new BridgeError('Check the original deposit again.');
  await releaseClaim(key, noteId, original, { reviewed, signal, execution });
  signal.throwIfAborted();
}
