import { connectMiden, parseAmount, type EvmWallet } from '@gotty/miden';
import { mergeOperationHandle, parseOperationHandle, waitForInclusion } from '@gotty/miden/operations';

// A single-tab example. Replace sessionStorage with your app's private store for durable recovery.
export async function openPayments(wallet: EvmWallet, signal: AbortSignal, accountId?: string) {
  const key = (account: string, proposal: string) => `gotty/testnet/${account}/${proposal}`;
  function load(account: string, proposal: string) {
    const raw = sessionStorage.getItem(key(account, proposal));
    if (raw === null) return;
    const saved = parseOperationHandle(JSON.parse(raw), account);
    if (saved.proposalId !== proposal) throw new Error('This checkpoint belongs to another payment.');
    return saved;
  }

  const session = await connectMiden({
    wallet, signal, ...(accountId !== undefined && { accountId }),
    // Called before the wallet prompt and again with the transaction ID before broadcast.
    onOperationUpdate(next, active) {
      active.throwIfAborted();
      const saved = mergeOperationHandle(load(next.accountId, next.proposalId), next);
      sessionStorage.setItem(key(next.accountId, next.proposalId), JSON.stringify(saved));
    },
  });

  return {
    session,
    prepare(to: string, usdcx: string) {
      return session.prepareSend({ to, amount: parseAmount(usdcx), reusePendingProposal: false });
    },
    // Remember review.id with the order. After a reload, reconnect and call check with that same ID.
    async check(proposalId: string) {
      const saved = load(session.id, proposalId);
      if (!saved) throw new Error('No checkpoint in this tab. Check the original payment before trying again.');
      if (!saved.txId) return session.getOperationStatus(saved);
      return waitForInclusion(session, saved);
    },
  };
}
