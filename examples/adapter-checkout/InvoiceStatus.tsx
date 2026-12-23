import { useEffect, useEffectEvent, useState } from 'react';
import { waitForPaymentStatus } from '@gotty/miden/dapp';
import type { GottyWalletAdapter } from '@gotty/miden/wallet-adapter';
import { recordStatus, type Invoice } from './invoices';

type Props = {
  adapter: GottyWalletAdapter;
  invoice: Invoice;
  database?: string;
  busy: boolean;
  refresh(): Promise<void>;
};

/** Leave manual checks available and stop waiting when this invoice or its wallet goes away. */
export function InvoiceStatus({ adapter, invoice, database, busy, refresh }: Props) {
  const [interrupted, setInterrupted] = useState(false);
  const update = useEffectEvent(refresh);
  const { id, payer, transactionId } = invoice;
  const status = invoice.status.status;
  const waiting = status === 'pending' || status === 'confirmed';
  useEffect(() => {
    if (busy || !waiting) return;
    const scope = new AbortController();
    const { signal } = scope;
    setInterrupted(false);
    async function follow() {
      try {
        let confirmed = status === 'confirmed' || Boolean(transactionId);
        const result = await waitForPaymentStatus(async requestId => {
          const reply = await adapter.getPaymentStatus(requestId);
          if (!confirmed && reply.status === 'confirmed' && !signal.aborted && adapter.address === payer) {
            confirmed = true;
            await recordStatus(invoice, reply, undefined, database);
            if (!signal.aborted && adapter.address === payer) await update();
          }
          return reply;
        }, id, { signal });
        if (signal.aborted || adapter.address !== payer) return;
        // A terminal response cannot erase a previously observed transaction. Ask the user to reconcile it.
        if (confirmed && result.status !== 'included') {
          setInterrupted(true);
          return;
        }
        await recordStatus(invoice, result, undefined, database);
        if (!signal.aborted && adapter.address === payer) await update();
      } catch {
        if (!signal.aborted) setInterrupted(true);
      }
    }
    void follow();
    return () => scope.abort();
    // Saving an intermediate confirmation leaves this poll and its original deadline in place.
  }, [adapter, busy, database, id, payer, transactionId, waiting]);

  const detail = busy ? 'Waiting for the wallet host…'
    : waiting && interrupted ? 'Automatic checks stopped. Check this order again for the receipt. Confirm the outcome with the recipient before paying again.'
    : waiting ? 'Checking this order for a transaction ID and block…'
    : status === 'unknown' ? 'The outcome is unverified. Check the original order with the same account. If it stays unresolved, compare wallet history with the recipient’s records before paying again.'
    : status === 'denied' ? 'The wallet host declined this request.' : undefined;
  return <>
    <dd role="status">{invoice.transactionId && status !== 'included' ? 'Transaction ID saved, awaiting block' : status}</dd>
    {detail && <dd>{detail}</dd>}
  </>;
}
