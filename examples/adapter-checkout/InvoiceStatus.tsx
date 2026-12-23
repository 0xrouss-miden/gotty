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
        const result = await waitForPaymentStatus(requestId => adapter.getPaymentStatus(requestId), id, { signal });
        if (signal.aborted || adapter.address !== payer) return;
        // A terminal response cannot erase a previously observed transaction. Ask the user to reconcile it.
        if ((transactionId && result.status !== 'included') || (status === 'confirmed' && result.status === 'denied')) {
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
  }, [adapter, busy, database, id, payer, status, transactionId, waiting]);

  const detail = busy ? 'Waiting for the wallet host…'
    : waiting && interrupted ? 'Automatic checks stopped. Check this order again for the receipt.'
    : waiting ? 'Checking this order for a transaction ID and block…'
    : status === 'unknown' ? 'The outcome is unverified. Check the original order before trying again.'
    : status === 'denied' ? 'The wallet host declined this request.' : undefined;
  return <>
    <dd role="status">{invoice.transactionId && status !== 'included' ? 'included (block unavailable)' : status}</dd>
    {detail && <dd>{detail}</dd>}
  </>;
}
