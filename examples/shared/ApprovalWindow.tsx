import type { AccountSnapshot, OperationHandle } from '@gotty/miden';

// SDK preflight requires a block strictly before expiry. An already signed
// operation can still land in the deadline block, so inspection waits for the next.
export function signingClosed(deadline: number | undefined, height: number | undefined): boolean {
  return deadline !== undefined && height !== undefined && height >= deadline;
}

export function pastApprovalWindow(deadline: number | undefined, height: number | undefined): boolean {
  return deadline !== undefined && height !== undefined && height > deadline;
}

// A pending account can reflect a Guardian queue, an unsynced balance or an
// unconfirmed submission. Block height alone never establishes the outcome.
export function PendingUpdate({ snapshot, operations = [], journal = false }: {
  snapshot: AccountSnapshot; operations?: readonly OperationHandle[]; journal?: boolean;
}) {
  const candidates = operations.filter(item => item.accountId === snapshot.account.id &&
    item.nonce === snapshot.guardian.nonce + 1 && item.proposalId !== snapshot.receipt?.proposalId);
  const deadline = candidates.length === 1 ? candidates[0].approvalExpiresAt : undefined;
  const height = snapshot.syncHeight;
  return <span>
    {pastApprovalWindow(deadline, height)
      ? <>The saved approval window closed at block {deadline}. The outcome is still unconfirmed.</>
      : <>Account update pending.{deadline !== undefined && <> Approval deadline is block {deadline}.</>}</>}
    {' '}Last synced block {height}.{' '}
    {journal ? <a href="#saved-operations">{operations.length ? 'Review saved operations' : 'Review recovery options'}</a> :
      <a href="#candidate-recovery">Review recovery options</a>} before signing again.
  </span>;
}
