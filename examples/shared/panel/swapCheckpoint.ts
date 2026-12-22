import type { OperationHandle } from '@gotty/miden';

const swapCheckpointKey = (wallet: string, accountId: string) => `gotty.example.swap-fill.v1.${wallet.toLowerCase()}.${accountId}`;

export type StoredSwap = OperationHandle & { locallyRejected?: true; swapKind?: 'swap-offer' };

export function operationHandle({ locallyRejected: _, swapKind: _kind, ...handle }: StoredSwap): OperationHandle { return handle; }

export function readSwap(wallet: string, accountId: string): StoredSwap | undefined {
  const raw = sessionStorage.getItem(swapCheckpointKey(wallet, accountId));
  if (!raw) return;
  let saved: StoredSwap | null;
  try { saved = JSON.parse(raw); } catch { return; }
  // getOperationStatus validates the full handle against the connected account and Guardian.
  if (saved?.version === 1 && saved.network === 'testnet' && saved.accountId === accountId && typeof saved.proposalId === 'string') return saved;
}

export function saveSwap(wallet: string, accountId: string, swap: StoredSwap) {
  sessionStorage.setItem(swapCheckpointKey(wallet, accountId), JSON.stringify(swap));
}

export class SwapSaveError extends Error {
  constructor(readonly beforeApproval: boolean) {
    super(beforeApproval
      ? 'Could not save this swap. The wallet stopped before requesting approval.'
      : 'Approval was recorded. The wallet stopped before broadcasting because the transaction ID could not be saved. Keep this tab open to check status.');
  }
}
