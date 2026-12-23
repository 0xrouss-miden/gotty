import { useCallback, useEffect, useRef, useState } from 'react';
import type { GottyWalletAdapter } from '@gotty/miden/wallet-adapter';
import { PaymentHostError, toTestnetAccountId } from '@gotty/miden/dapp';
import { acknowledgeDelivery, downloadDelivery, readDelivery, saveDelivery, type DeliveryRecord } from '../checkout/delivery';
import { privateDeliveryKey, privatePayments, readInvoice, sameTerms, type Invoice } from './invoices';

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
  const lifetime = useRef<AbortController>(undefined);
  const [file, setFile] = useState<DeliveryRecord>();
  const [message, setMessage] = useState('');
  const [ready, setReady] = useState(false);
  const checkInvoice = useCallback(async (signal: AbortSignal) => {
    try {
      signal.throwIfAborted();
      const key = { host, payer, recipient, id: invoice.id };
      const saved = await readInvoice(key, privatePayments);
      signal.throwIfAborted();
      if (!saved || toTestnetAccountId(saved.recipient) !== toTestnetAccountId(recipient) ||
          toTestnetAccountId(saved.payer) !== toTestnetAccountId(payer) || !sameTerms(saved, invoice)) {
        throw new Error('The saved invoice does not match this merchant recipient and paying account.');
      }
      return privateDeliveryKey(key);
    } catch (failure) {
      if (!signal.aborted) { setReady(false); setFile(undefined); }
      throw failure;
    }
  }, [host, payer, recipient, invoice]);

  useEffect(() => {
    const scope = new AbortController();
    lifetime.current = scope;
    const stop = () => scope.abort();
    adapter.on('disconnect', stop);
    setReady(false);
    setFile(undefined);
    void checkInvoice(scope.signal).then(key => readDelivery(key.scope, key.order, scope.signal)).then(saved => {
      if (!scope.signal.aborted) { setFile(saved); setReady(true); }
    }).catch(() => { if (!scope.signal.aborted) setMessage('The saved invoice and its private delivery could not be verified in this browser.'); });
    return () => { scope.abort(); adapter.off('disconnect', stop); };
  }, [adapter, checkInvoice]);

  async function receive() {
    const scope = lifetime.current;
    if (!scope || scope.signal.aborted || adapter.address !== payer || !adapter.receivePrivatePayment) return;
    setMessage('');
    try {
      const key = await checkInvoice(scope.signal);
      const delivery = await adapter.receivePrivatePayment(invoice.id, async (original, signal) => {
        const active = AbortSignal.any([signal, scope.signal]);
        await checkInvoice(active);
        await saveDelivery(key.scope, key.order, original, active);
      });
      scope.signal.throwIfAborted();
      if (delivery.state === 'acknowledged') {
        if (!await acknowledgeDelivery(key.scope, key.order, scope.signal)) throw new Error('The saved original is missing from this browser.');
      } else {
        setMessage(delivery.state === 'awaiting-funding' ? 'The transfer has not yet been verified for delivery.'
          : 'Delivery was unavailable. Check this invoice and try receiving the same note again.');
      }
    } catch (failure) {
      if (scope.signal.aborted) return;
      if (failure instanceof PaymentHostError && failure.code === 'denied') {
        setMessage('The wallet kept the original. You can receive it later for this invoice.');
      } else {
        throw new Error(`Could not receive the private note. ${failure instanceof Error ? failure.message : 'Check delivery again.'}`, { cause: failure });
      }
    } finally {
      if (!scope.signal.aborted) {
        const key = await checkInvoice(scope.signal);
        const saved = await readDelivery(key.scope, key.order, scope.signal);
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
        const key = await checkInvoice(signal);
        await downloadDelivery(key.scope, key.order, signal);
      })}>Download saved note</button>}
      {file?.acknowledged && invoice.status.status === 'included' && <button className="secondary" disabled={busy} onClick={startAnother}>Start another purchase</button>}
    </div>
    {message && <p role="status">{message}</p>}
  </section>;
}
