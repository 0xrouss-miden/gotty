import { useEffect, useRef, useState, type RefObject, type FormEvent } from 'react';
import { ConsumeTransaction } from '@miden-sdk/miden-wallet-adapter-base';
import { useWallet } from '@miden-sdk/miden-wallet-adapter-react';
import { GottyPaymentStatusError, GottyPrivateClaimUnavailableError, type GottyPrivateClaim, type GottyWalletAdapter } from '@gotty/miden/wallet-adapter';
import { deniedWithoutTransaction, invoiceSelection, payouts, readInvoices, recordStatus, reservePayout, type Payout } from './invoices';
import { InvoiceStatus } from './InvoiceStatus';

export type PayoutReservation = (claim: GottyPrivateClaim, signal: AbortSignal) => Promise<string>;
type Props = { host: string; address: string; adapter: GottyWalletAdapter; reservation: RefObject<PayoutReservation | undefined> };
const nativeFaucet = '0x4cbdcaffe75f0a317482224dae6436';

export function PayoutCheckout({ host, address, adapter, reservation }: Props) {
  const { requestConsume } = useWallet();
  const [rows, setRows] = useState<Payout[]>([]);
  const [selectedId, select] = useState('');
  const [ready, setReady] = useState(false);
  const [retry, setRetry] = useState('');
  const [deniedId, setDeniedId] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const active = useRef(false);
  const working = useRef(false);
  const live = () => active.current && adapter.address === address;
  const selected = rows.find(row => row.id === selectedId);

  useEffect(() => {
    let open = true;
    active.current = true;
    void readInvoices<Payout>(host, address, payouts).then(saved => {
      if (!open) return;
      setRows(saved);
      const remembered = invoiceSelection(host, address, undefined, 'payout');
      select(saved.find(row => row.id === remembered)?.id ?? (saved.length === 1 ? saved[0].id : ''));
      setReady(true);
    }).catch(() => { if (open) setError('Enable IndexedDB to save this payout before claiming.'); });
    return () => { open = false; active.current = false; reservation.current = undefined; };
  }, [address, host, reservation]);

  async function run(action: () => Promise<void>) {
    if (!live() || working.current) return;
    working.current = true;
    setBusy(true);
    setDeniedId('');
    setError('');
    setRetry('');
    try { await action(); }
    catch (failure) { if (live()) setError(failure instanceof Error ? failure.message : 'The payout could not be checked.'); }
    finally { working.current = false; if (live()) setBusy(false); }
  }

  async function refresh(id: string) {
    const saved = await readInvoices<Payout>(host, address, payouts);
    if (live()) {
      setRows(saved);
      const next = saved.find(row => row.id === id)?.id ?? '';
      invoiceSelection(host, address, next, 'payout');
      select(next);
    }
  }

  async function check(row: Payout) {
    const status = await adapter.getPaymentStatus(row.id);
    await recordStatus(row, status, undefined, payouts);
    await refresh(row.id);
    if (!live()) return;
    if (status.status === 'denied') setDeniedId(row.id);
    else if (deniedWithoutTransaction(row) && (status.status === 'unknown' || status.status === 'pending')) {
      setError(`The wallet currently reports ${status.status} for this request. Check wallet history before claiming again.`);
    } else if (status.status === 'unknown') setRetry(row.id);
  }

  async function claim(form: HTMLFormElement, prior?: Payout) {
    if (!requestConsume || !ready) return;
    const values = new FormData(form);
    const file = values.get('file');
    const noteId = prior?.noteId ?? String(values.get('noteId')).trim().toLowerCase();
    const faucetId = prior?.faucetId ?? String(values.get('faucetId')).trim().toLowerCase();
    const units = prior?.amount.toString() ?? String(values.get('amount')).trim();
    const amount = Number(units);
    if (!/^0x[0-9a-f]{64}$/.test(noteId) || !/^0x[0-9a-f]{30}$/.test(faucetId) || !/^[1-9][0-9]*$/.test(units) || !Number.isSafeInteger(amount)) {
      throw new Error('Enter the original note ID, hexadecimal issuer and a positive safe integer in base units.');
    }
    if (!(file instanceof File) || file.size < 1 || file.size > 64 * 1024) throw new Error('Choose a nonempty payout file up to 64 KiB.');
    const bytes = new Uint8Array(await file.arrayBuffer());
    const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), b => b.toString(16).padStart(2, '0')).join('');
    if (!live()) return;
    if (prior && prior.digest !== digest) throw new Error('The file differs from the original payout. Check its status before trying again.');
    const id = prior?.id ?? crypto.randomUUID();
    let row: Payout | undefined;
    const bind: PayoutReservation = async (terms, signal) => {
      signal.throwIfAborted();
      if (!live() || reservation.current !== bind || terms.noteId !== noteId || terms.faucetId !== faucetId ||
          terms.amount !== amount || (prior && terms.accountId !== prior.recipient)) throw new Error('The payout or receiving wallet changed.');
      const saved: Payout = prior ?? { id, host, payer: address, recipient: terms.accountId, faucetId, amount, noteId, digest,
        title: 'Private payout', createdAt: Date.now(), status: { status: 'unknown' } };
      // A replacement requires current host evidence even when opened from the blank form.
      const attempts = await readInvoices<Payout>(host, address, payouts);
      const verifiedDenials = new Set<string>();
      for (const attempt of attempts) {
        if (attempt.noteId !== noteId || !deniedWithoutTransaction(attempt)) continue;
        signal.throwIfAborted();
        const status = await adapter.getPaymentStatus(attempt.id);
        signal.throwIfAborted();
        if (status.status === 'denied') verifiedDenials.add(attempt.id);
        else if (status.status !== 'unknown' && status.status !== 'pending') await recordStatus(attempt, status, undefined, payouts);
      }
      signal.throwIfAborted();
      try { await reservePayout(saved, prior !== undefined, verifiedDenials); }
      catch { throw new Error('Could not reserve this payout. Check the saved payout for this note and your browser storage.'); }
      row = saved;
      signal.throwIfAborted();
      if (!live() || reservation.current !== bind) throw new Error('The wallet connection changed.');
      return saved.id;
    };
    reservation.current = bind;
    try {
      const txId = await requestConsume(new ConsumeTransaction(faucetId, noteId, 'private', amount, bytes));
      if (!row) throw new Error('The receiving wallet did not reserve the payout.');
      await recordStatus(row, { status: 'confirmed' }, txId, payouts);
      if (live()) await recordStatus(row, await adapter.getPaymentStatus(row.id), undefined, payouts);
    } catch (failure) {
      if (row && failure instanceof GottyPaymentStatusError && failure.requestId === row.id) {
        await recordStatus(row, { status: failure.status }, undefined, payouts);
        if (live() && failure.status === 'denied') setDeniedId(row.id);
      } else if (row && failure instanceof GottyPrivateClaimUnavailableError && failure.requestId === row.id) {
        throw new Error('This payout is unavailable to claim. Check delivery with the sender, then check the saved payout.', { cause: failure });
      } else if (row && failure instanceof Error) {
        throw new Error(`${failure.message} Check payout status before trying again.`, { cause: failure });
      } else { throw failure; }
    } finally {
      if (reservation.current === bind) reservation.current = undefined;
      form.reset();
      await refresh(id);
    }
  }

  const reselect = selected && retry === selected.id && !selected.transactionId && selected.status.status === 'unknown';
  const canCorrect = selected && deniedId === selected.id && rows.filter(row => row.noteId === selected.noteId).every(deniedWithoutTransaction);
  const correcting = canCorrect && retry === selected.id;
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    void run(() => claim(form, reselect ? selected : undefined));
  }
  return <section aria-label="Private payout">
    <h2>Claim a private payout</h2>
    <dl><dt>Receiving Miden account</dt><dd><code>{address}</code></dd></dl>
    {rows.length > 0 && <label>Saved payouts
      <select value={selectedId} disabled={busy} onChange={event => { invoiceSelection(host, address, event.target.value, 'payout'); select(event.target.value); setRetry(''); setError(''); }}>
        <option value="">New payout</option>
        {rows.map(row => <option key={row.id} value={row.id}>{row.id}</option>)}
      </select>
    </label>}
    {selected && <>
      <dl>
        <dt>Payout request ID</dt><dd><code>{selected.id}</code></dd>
        <dt>Payout note ID</dt><dd><code>{selected.noteId}</code></dd>
        <dt>Payout amount</dt><dd>{selected.amount} base units</dd>
        <dt>Asset issuer</dt><dd><code>{selected.faucetId}</code></dd>
        <dt>Claim status</dt><InvoiceStatus key={selected.id} invoice={selected} adapter={adapter} database={payouts}
          busy={busy} refresh={() => refresh(selected.id)} />
        {selected.transactionId && <><dt>Claim transaction ID</dt><dd><code>{selected.transactionId}</code></dd></>}
        {selected.status.status === 'included' && <><dt>Included in block</dt><dd>{selected.status.block}</dd></>}
      </dl>
      <button disabled={busy} onClick={() => void run(() => check(selected))}>Check payout status</button>
      {canCorrect && !correcting && <button disabled={busy} onClick={() => { setError(''); setRetry(selected.id); }}>Start a new claim for this note</button>}
    </>}
    {ready && (!selected || reselect || correcting) && <form key={selectedId} onSubmit={submit}>
      <fieldset disabled={busy}>
      {(!selected || correcting) && <>
        <label>Payout note ID<input name="noteId" defaultValue={selected?.noteId} readOnly={!!correcting} required /></label>
        <label>Asset issuer (hex)<input name="faucetId" defaultValue={selected?.faucetId ?? (import.meta.env.VITE_CHECKOUT_FAUCET_ID || nativeFaucet)} required /></label>
        <label>Amount in base units<input name="amount" inputMode="numeric" defaultValue={selected?.amount} required /></label>
      </>}
      {reselect && <p>If the wallet host’s records changed, check wallet history before sharing the original file again.</p>}
      <label>{reselect ? 'Original payout file' : 'Private payout file'} (up to 64 KiB)<input name="file" type="file" required /></label>
      <button disabled={!requestConsume}>{reselect ? 'Review original payout' : 'Review payout with wallet'}</button>
      </fieldset>
    </form>}
    {error && <p role="alert">{error}</p>}
  </section>;
}
