import { useEffect, useRef, useState } from 'react';
import type { GottyWalletAdapter } from '@gotty/miden/wallet-adapter';
import { PaymentHostError } from '@gotty/miden/dapp';
import { acknowledgeDelivery, downloadDelivery, readDelivery, saveDelivery, type DeliveryRecord } from '../checkout/delivery';
import { privatePayments, readInvoice, sameTerms, type Invoice } from './invoices';

const lastDeliveryKey = (host: string, recipient: string) => JSON.stringify(['gotty:adapter:last-delivery', host, recipient]);

async function checkInvoice(host: string, payer: string, id: string, recipient: string, signal: AbortSignal, expected?: Invoice) {
  signal.throwIfAborted();
  const saved = await readInvoice({ host, payer, id }, privatePayments);
  signal.throwIfAborted();
  if (!saved || saved.host !== host || saved.payer !== payer || saved.id !== id || saved.recipient !== recipient ||
      (expected && !sameTerms(saved, expected))) throw new Error('The saved invoice does not match this merchant recipient and paying account.');
}

type Props = {
  adapter: GottyWalletAdapter;
  invoice: Invoice;
  host: string;
  payer: string;
  recipient: string;
  busy: boolean;
  run(action: () => Promise<void>): Promise<void>;
  resume?: () => Promise<void>;
  startAnother(): void;
};

export function InvoiceDelivery({ adapter, invoice, host, payer, recipient, busy, run, resume, startAnother }: Props) {
  const { id } = invoice;
  const lifetime = useRef<AbortController>(undefined);
  const [file, setFile] = useState<DeliveryRecord>();
  const [message, setMessage] = useState('');
  const [ready, setReady] = useState(false);

  useEffect(() => {
    const scope = new AbortController();
    lifetime.current = scope;
    const stop = () => scope.abort();
    adapter.on('disconnect', stop);
    setReady(false);
    setFile(undefined);
    void checkInvoice(host, payer, id, recipient, scope.signal, invoice).then(() => readDelivery(host, { account: payer, id }, scope.signal)).then(saved => {
      if (!scope.signal.aborted) { setFile(saved); setReady(true); }
    }).catch(() => { if (!scope.signal.aborted) setMessage('The saved invoice and its private delivery could not be verified in this browser.'); });
    return () => { scope.abort(); adapter.off('disconnect', stop); };
  }, [adapter, host, id, invoice, payer, recipient]);

  async function receive() {
    const scope = lifetime.current;
    if (!scope || scope.signal.aborted || adapter.address !== payer || !adapter.receivePrivatePayment) return;
    const order = { account: payer, id };
    setMessage('');
    try {
      await checkInvoice(host, payer, id, recipient, scope.signal, invoice);
      const delivery = await adapter.receivePrivatePayment(id, async (original, signal) => {
        const active = AbortSignal.any([signal, scope.signal]);
        await checkInvoice(host, payer, id, recipient, active, invoice);
        await saveDelivery(host, order, original, active);
        // The merchant can download its durable copy after the paying wallet disconnects.
        try { sessionStorage.setItem(lastDeliveryKey(host, recipient), JSON.stringify(order)); } catch { /* The invoice remains in IndexedDB. */ }
      });
      scope.signal.throwIfAborted();
      if (delivery.state === 'acknowledged') {
        if (!await acknowledgeDelivery(host, order, scope.signal)) throw new Error('The saved original is missing from this browser.');
      } else {
        setMessage(delivery.state === 'awaiting-funding' ? 'The transfer has not yet been verified for delivery.'
          : 'Delivery was unavailable. Check this invoice and try receiving the same note again.');
      }
    } catch (failure) {
      if (scope.signal.aborted) return;
      if (failure instanceof PaymentHostError && failure.code === 'denied') {
        setMessage('The wallet kept the original. You can receive it later for this invoice.');
      } else {
        throw new Error(`Could not receive the private note. ${failure instanceof Error ? failure.message : 'Check delivery again.'}`);
      }
    } finally {
      if (!scope.signal.aborted) {
        await checkInvoice(host, payer, id, recipient, scope.signal, invoice);
        const saved = await readDelivery(host, order, scope.signal);
        if (!scope.signal.aborted) setFile(saved);
      }
    }
  }

  const ended = ['denied', 'expired', 'replaced'].includes(invoice.status.status);
  return <section aria-label="Private note delivery">
    <dl><dt>File delivery</dt><dd role="status">{file?.acknowledged ? 'Saved and acknowledged by the wallet host'
      : file ? 'Saved in this browser, awaiting acknowledgement' : ready ? 'Original not received' : 'Checking saved delivery'}</dd>
      {file && <><dt>Private note ID</dt><dd><code>{file.noteId}</code></dd></>}
    </dl>
    <div className="actions">
      {resume && ready && !file && <button className="secondary" disabled={busy} onClick={() => void run(resume)}>Resume this invoice</button>}
      {!ended && !file?.acknowledged && <button disabled={busy || !ready || !adapter.receivePrivatePayment} onClick={() => void run(receive)}>Receive private note</button>}
      {file && <button className="secondary" disabled={busy} onClick={() => void run(async () => {
        const signal = lifetime.current?.signal;
        if (!signal) return;
        await checkInvoice(host, payer, id, recipient, signal, invoice);
        await downloadDelivery(host, { id, account: payer }, signal);
      })}>Download saved note</button>}
      {file?.acknowledged && invoice.transactionId && <button className="secondary" disabled={busy} onClick={startAnother}>Start another purchase</button>}
    </div>
    {message && <p role="status">{message}</p>}
  </section>;
}

export function LastMerchantNote({ host, recipient }: { host: string; recipient: string }) {
  const [order] = useState<{ account: string; id: string } | undefined>(() => {
    try {
      const saved = JSON.parse(sessionStorage.getItem(lastDeliveryKey(host, recipient)) ?? 'null');
      if (typeof saved?.account === 'string' && typeof saved.id === 'string') return { account: saved.account, id: saved.id };
    } catch { /* The merchant may have no previous delivery in this tab. */ }
  });
  const [error, setError] = useState('');
  const lifetime = useRef<AbortController>(undefined);
  useEffect(() => {
    const scope = new AbortController();
    lifetime.current = scope;
    return () => scope.abort();
  }, []);

  if (!order) return null;
  async function download() {
    const signal = lifetime.current?.signal;
    if (!order || !signal || signal.aborted) return;
    try {
      await checkInvoice(host, order.account, order.id, recipient, signal);
      await downloadDelivery(host, order, signal);
    } catch { if (!signal.aborted) setError('The saved merchant note is unavailable in this browser.'); }
  }
  return <>
    <button className="secondary" onClick={() => void download()}>Download last saved merchant note</button>
    {error && <p role="alert">{error}</p>}
  </>;
}
