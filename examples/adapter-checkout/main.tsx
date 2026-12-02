import { useEffect, useRef, useState, type RefObject } from 'react';
import { createRoot } from 'react-dom/client';
import { AllowedPrivateData, PrivateDataPermission, Transaction, WalletAdapterNetwork } from '@miden-sdk/miden-wallet-adapter-base';
import { WalletProvider, useWallet } from '@miden-sdk/miden-wallet-adapter-react';
import { GottyPaymentStatusError, GottyWalletAdapter } from '@gotty/miden/wallet-adapter';
import { invoiceSelection, readInvoice, readInvoices, recordOutput, recordStatus, sameTerms, saveInvoice, type Invoice } from './invoices';
import { PayoutCheckout, type PayoutReservation } from './PayoutCheckout';
import '../shared/styles.css';

const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
const hostOrigin = import.meta.env.VITE_CHECKOUT_HOST_ORIGIN?.trim() || (loopback ? 'http://localhost:5173' : '');
const recipient = import.meta.env.VITE_CHECKOUT_RECIPIENT?.trim();
const faucetId = import.meta.env.VITE_CHECKOUT_FAUCET_ID?.trim() || '0x4cbdcaffe75f0a317482224dae6436';
const mode = new URLSearchParams(location.search).get('mode');
const readOutputs = mode === 'outputs';
const title = 'Day pass';
const amount = 1_000;
const permissions = [PrivateDataPermission.UponRequest, WalletAdapterNetwork.Testnet, AllowedPrivateData.None] as const;
type Props = { adapter: GottyWalletAdapter; current: RefObject<Invoice | undefined> };
const message = (error: unknown) => error instanceof Error ? error.message : 'The wallet request could not be completed.';

function Store({ adapter, current, payer }: Props & { payer: string }) {
  const { requestTransaction, waitForTransaction } = useWallet();
  const [invoices, setInvoices] = useState<Invoice[]>([]);
  const [selectedId, select] = useState<string>();
  const [ready, setReady] = useState(false);
  const [creating, setCreating] = useState(false);
  const [checkedUnknown, setCheckedUnknown] = useState<Invoice>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const active = useRef(false);
  const working = useRef(false);
  const selected = invoices.find(row => row.id === selectedId);
  const live = () => active.current && adapter.address === payer;

  useEffect(() => {
    let open = true;
    active.current = true;
    void readInvoices(hostOrigin, payer).then(rows => {
      if (!open) return;
      setInvoices(rows);
      const remembered = invoiceSelection(hostOrigin, payer);
      select(rows.find(row => row.id === remembered)?.id ?? (rows.length === 1 ? rows[0].id : undefined));
      setReady(true);
    }).catch(() => { if (open) setError('Enable IndexedDB to save invoices before payment.'); });
    return () => { open = false; active.current = false; };
  }, [payer]);

  async function run(action: () => Promise<void>) {
    if (!live() || working.current) return;
    working.current = true;
    setCheckedUnknown(undefined);
    setBusy(true);
    setError('');
    try { await action(); }
    catch (failure) { if (live()) setError(message(failure)); }
    finally {
      working.current = false;
      if (live()) setBusy(false);
    }
  }

  function selectInvoice(id: string) {
    invoiceSelection(hostOrigin, payer, id);
    select(id);
  }

  async function refreshList(invoice: Invoice) {
    const rows = await readInvoices(hostOrigin, payer);
    if (live()) { setInvoices(rows); selectInvoice(invoice.id); }
  }

  async function submit(invoice: Invoice) {
    if (!requestTransaction || !live()) return;
    current.current = invoice;
    try {
      const transfer = Transaction.createSendTransaction(invoice.payer, invoice.recipient, invoice.faucetId, 'public', invoice.amount);
      const txId = await requestTransaction(transfer);
      await recordStatus(invoice, { status: 'confirmed' }, txId);
      if (live()) await recordStatus(invoice, await adapter.getPaymentStatus(invoice.id));
    } catch (failure) {
      if (failure instanceof GottyPaymentStatusError && failure.requestId === invoice.id) {
        await recordStatus(invoice, { status: failure.status });
      } else {
        throw failure;
      }
    } finally {
      if (current.current === invoice) current.current = undefined;
      await refreshList(invoice);
    }
  }

  async function pay() {
    if (!requestTransaction || !recipient || !ready || (selected && !creating)) return;
    const invoice: Invoice = { id: crypto.randomUUID(), host: hostOrigin, payer, title, recipient, faucetId,
      amount, createdAt: Date.now(), status: { status: 'unknown' } };
    await saveInvoice(invoice);
    await refreshList(invoice);
    if (!live()) return;
    setCreating(false);
    await submit(invoice);
  }

  async function viewNote(invoice: Invoice) {
    const txHash = invoice.transactionId;
    if (!waitForTransaction || !txHash) return;
    const result = await waitForTransaction(txHash, 30_000);
    try {
      if (!live()) return;
      if (result.txHash !== txHash || result.outputNotes.length !== 1) throw new Error('The output did not match this invoice.');
      const id = result.outputNotes[0].id();
      try { await recordOutput(invoice, txHash, id.toString()); }
      finally { id.free(); }
      await refreshList(invoice);
    } finally { for (const note of result.outputNotes) note.free(); }
  }

  async function check(invoice: Invoice) {
    const status = await adapter.getPaymentStatus(invoice.id);
    await recordStatus(invoice, status);
    await refreshList(invoice);
    if (live() && status.status === 'unknown') setCheckedUnknown(invoice);
  }

  const showNew = ready && (creating || invoices.length === 0);
  const terminal = selected && (selected.transactionId || ['included', 'expired', 'replaced', 'denied'].includes(selected.status.status));
  const resumable = selected && checkedUnknown && sameTerms(selected, checkedUnknown) && !selected.transactionId &&
    selected.status.status === 'unknown';
  const terms = showNew ? { title, recipient, faucetId, amount } : selected;
  return <section aria-label="Merchant invoice">
    {invoices.length > 0 && <label>Saved invoices
      <select value={selectedId ?? ''} disabled={busy} onChange={event => { selectInvoice(event.target.value); setCreating(false); setCheckedUnknown(undefined); setError(''); }}>
        {!selectedId && <option value="" disabled>Choose an invoice</option>}
        {invoices.map(row => <option key={row.id} value={row.id}>{row.title} · {row.id}</option>)}
      </select>
    </label>}
    {terms && <>
      <h2>{terms.title}</h2>
      <dl>
        <dt>Paying Miden account</dt><dd><code>{payer}</code></dd>
        <dt>Merchant recipient</dt><dd><code>{terms.recipient}</code></dd>
        <dt>Asset issuer</dt><dd><code>{terms.faucetId}</code></dd>
        <dt>Price</dt><dd>{terms.amount} base units</dd>
      </dl>
    </>}
    {showNew && <button disabled={busy || !recipient || !requestTransaction} onClick={() => void run(pay)}>Pay for day pass</button>}
    {showNew && !recipient && <p role="alert">Configure VITE_CHECKOUT_RECIPIENT for this checkout.</p>}
    {!showNew && selected && <>
      <dl>
        <dt>Invoice ID</dt><dd><code>{selected.id}</code></dd>
        <dt>Payment status</dt><dd role="status">{selected.transactionId && selected.status.status !== 'included' ? 'included (block unavailable)' : selected.status.status}</dd>
        {selected.transactionId && <><dt>Transaction ID</dt><dd><code>{selected.transactionId}</code></dd></>}
        {selected.status.status === 'included' && <><dt>Included in block</dt><dd>{selected.status.block}</dd></>}
        {readOutputs && selected.noteId && <><dt>Public payment note ID</dt><dd><code>{selected.noteId}</code></dd></>}
      </dl>
      <div className="actions">
        <button disabled={busy} onClick={() => void run(() => check(selected))}>Check invoice status</button>
        {readOutputs && waitForTransaction && selected.transactionId && !selected.noteId &&
          <button className="secondary" disabled={busy} onClick={() => void run(() => viewNote(selected))}>View public payment note</button>}
        {resumable && <button className="secondary" disabled={busy} onClick={() => void run(() => submit(selected))}>Resume this invoice</button>}
        {terminal && <button className="secondary" disabled={busy} onClick={() => { setCreating(true); setCheckedUnknown(undefined); }}>Start another purchase</button>}
      </div>
      {resumable && <p>If the wallet host’s records were cleared or changed, check wallet history before resuming this invoice.</p>}
    </>}
    {error && <p role="alert">{error}</p>}
  </section>;
}

function Checkout({ adapter, current, reservation }: Props & { reservation: RefObject<PayoutReservation | undefined> }) {
  const { wallet, address, connected, connecting, disconnecting, select, connect, disconnect } = useWallet();
  const [error, setError] = useState('');
  // Selecting the sole configured adapter does not connect or request an address.
  useEffect(() => { if (!wallet) select(adapter.name); }, [adapter, select, wallet]);
  return <>
    {connected && address ? <>
      <button className="secondary" disabled={disconnecting} onClick={() => void disconnect().catch(e => setError(message(e)))}>Disconnect payment host</button>
      {mode === 'payout' ? <PayoutCheckout key={address} host={hostOrigin} address={address} adapter={adapter} reservation={reservation} /> :
        <Store key={address} adapter={adapter} current={current} payer={address} />}
    </> : <button disabled={!wallet || connecting} onClick={() => {
      setError('');
      void connect(...permissions).catch(e => setError(message(e)));
    }}>Connect payment host</button>}
    {error && <p role="alert">{error}</p>}
  </>;
}

async function findInvoice(txHash: string, payer: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const invoices = await readInvoices(hostOrigin, payer);
  signal.throwIfAborted();
  const matches = invoices.filter(invoice => invoice.transactionId === txHash);
  if (matches.length !== 1) return;
  const invoice = matches[0];
  const transaction = Transaction.createSendTransaction(invoice.payer, invoice.recipient, invoice.faucetId, 'public', invoice.amount);
  return { requestId: invoice.id, transaction };
}

function App() {
  const current = useRef<Invoice>(undefined);
  const reservation = useRef<PayoutReservation>(undefined);
  const [adapters] = useState(() => [new GottyWalletAdapter({
    hostOrigin,
    privateP2idClaim: mode === 'payout' ? {
      getRequestId(claim, signal) {
        if (!reservation.current) throw new Error('Select the payout and its original note file first.');
        return reservation.current(claim, signal);
      },
    } : undefined,
    publicPaymentOutput: readOutputs ? { findInvoice } : undefined,
    async getRequestId(transaction, signal) {
      signal.throwIfAborted();
      const invoice = current.current;
      const terms = transaction.payload;
      if (!invoice || terms.senderAddress !== invoice.payer || terms.recipientAddress !== invoice.recipient ||
          terms.faucetId !== invoice.faucetId || terms.amount !== invoice.amount || terms.noteType !== 'public') {
        throw new Error('The transfer terms differ from the saved invoice.');
      }
      const saved = await readInvoice(invoice);
      signal.throwIfAborted();
      if (current.current !== invoice || !saved || !sameTerms(invoice, saved) || saved.transactionId || saved.status.status !== 'unknown') {
        throw new Error('The saved invoice changed. Check its status before continuing.');
      }
      return invoice.id;
    },
  })]);
  return <WalletProvider wallets={adapters} autoConnect={false} privateDataPermission={permissions[0]}
    network={permissions[1]} allowedPrivateData={permissions[2]} localStorageKey="gotty-adapter-selection">
    <Checkout adapter={adapters[0]} current={current} reservation={reservation} />
  </WalletProvider>;
}

createRoot(document.getElementById('root')!).render(<main>
  <header>Miden Testnet</header><h1>Wallet Adapter checkout</h1>
  {hostOrigin && window.parent !== window ? <App /> : <p>Open this checkout from its configured wallet host.</p>}
</main>);
