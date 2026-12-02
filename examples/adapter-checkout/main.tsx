import { useEffect, useRef, useState, type RefObject } from 'react';
import { createRoot } from 'react-dom/client';
import { AllowedPrivateData, PrivateDataPermission, Transaction, WalletAdapterNetwork } from '@miden-sdk/miden-wallet-adapter-base';
import { WalletProvider, useWallet } from '@miden-sdk/miden-wallet-adapter-react';
import { GottyPaymentStatusError, GottyWalletAdapter } from '@gotty/miden/wallet-adapter';
import { readInvoices, recordStatus, saveInvoice, type Invoice } from './invoices';
import '../shared/styles.css';

const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
const hostOrigin = import.meta.env.VITE_CHECKOUT_HOST_ORIGIN?.trim() || (loopback ? 'http://localhost:5173' : '');
const recipient = import.meta.env.VITE_CHECKOUT_RECIPIENT?.trim();
const faucetId = import.meta.env.VITE_CHECKOUT_FAUCET_ID?.trim() || '0x4cbdcaffe75f0a317482224dae6436';
const title = 'Day pass';
const amount = 1_000;
const permissions = [PrivateDataPermission.UponRequest, WalletAdapterNetwork.Testnet, AllowedPrivateData.None] as const;
type Props = { adapter: GottyWalletAdapter; current: RefObject<Invoice | undefined> };
const message = (error: unknown) => error instanceof Error ? error.message : 'The wallet request could not be completed.';

function Store({ adapter, current, payer }: Props & { payer: string }) {
  const { requestTransaction } = useWallet();
  const [invoices, setInvoices] = useState<Invoice[]>([]);
  const [selectedId, select] = useState<string>();
  const [ready, setReady] = useState(false);
  const [creating, setCreating] = useState(false);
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
      select(rows[0]?.id);
      setReady(true);
    }).catch(() => { if (open) setError('Enable IndexedDB to save invoices before payment.'); });
    return () => { open = false; active.current = false; };
  }, [payer]);

  async function run(action: () => Promise<void>) {
    if (!live() || working.current) return;
    working.current = true;
    setBusy(true);
    setError('');
    try { await action(); }
    catch (failure) { if (live()) setError(message(failure)); }
    finally {
      working.current = false;
      if (live()) setBusy(false);
    }
  }

  async function refreshList(invoice: Invoice) {
    const rows = await readInvoices(hostOrigin, payer);
    if (live()) { setInvoices(rows); select(invoice.id); }
  }

  async function pay() {
    if (!requestTransaction || !recipient || !ready || (selected && !creating)) return;
    const invoice: Invoice = { id: crypto.randomUUID(), host: hostOrigin, payer, title, recipient, faucetId,
      amount, createdAt: Date.now(), status: { status: 'unknown' } };
    await saveInvoice(invoice);
    await refreshList(invoice);
    if (!live()) return;
    setCreating(false);
    current.current = invoice;
    try {
      const transfer = Transaction.createSendTransaction(payer, recipient, faucetId, 'public', amount);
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

  const showNew = ready && (creating || !selected);
  const terminal = selected && ['included', 'expired', 'replaced', 'denied'].includes(selected.status.status);
  return <section aria-label="Merchant invoice">
    {invoices.length > 0 && <label>Saved invoices
      <select value={selectedId ?? ''} disabled={busy} onChange={event => { select(event.target.value); setCreating(false); setError(''); }}>
        {invoices.map(row => <option key={row.id} value={row.id}>{row.title} · {row.id}</option>)}
      </select>
    </label>}
    {(showNew || selected) && <>
      <h2>{showNew ? title : selected!.title}</h2>
      <dl>
        <dt>Paying Miden account</dt><dd><code>{payer}</code></dd>
        <dt>Merchant recipient</dt><dd><code>{showNew ? recipient : selected!.recipient}</code></dd>
        <dt>Asset issuer</dt><dd><code>{showNew ? faucetId : selected!.faucetId}</code></dd>
        <dt>Price</dt><dd>{showNew ? amount : selected!.amount} base units</dd>
      </dl>
    </>}
    {showNew && <button disabled={busy || !recipient || !requestTransaction} onClick={() => void run(pay)}>Pay for day pass</button>}
    {showNew && !recipient && <p role="alert">Configure VITE_CHECKOUT_RECIPIENT for this checkout.</p>}
    {!showNew && selected && <>
      <dl>
        <dt>Invoice ID</dt><dd><code>{selected.id}</code></dd>
        <dt>Payment status</dt><dd role="status">{selected.status.status}</dd>
        {selected.transactionId && <><dt>Transaction ID</dt><dd><code>{selected.transactionId}</code></dd></>}
        {selected.status.status === 'included' && <><dt>Included in block</dt><dd>{selected.status.block}</dd></>}
      </dl>
      <div className="actions">
        <button disabled={busy} onClick={() => void run(async () => {
          await recordStatus(selected, await adapter.getPaymentStatus(selected.id));
          await refreshList(selected);
        })}>Check invoice status</button>
        {terminal && <button className="secondary" disabled={busy} onClick={() => setCreating(true)}>Start another purchase</button>}
      </div>
    </>}
    {error && <p role="alert">{error}</p>}
  </section>;
}

function Checkout({ adapter, current }: Props) {
  const { wallet, address, connected, connecting, disconnecting, select, connect, disconnect } = useWallet();
  const [error, setError] = useState('');
  // Selecting the sole configured adapter does not connect or request an address.
  useEffect(() => { if (!wallet) select(adapter.name); }, [adapter, select, wallet]);
  return <>
    {connected && address ? <>
      <button className="secondary" disabled={disconnecting} onClick={() => void disconnect().catch(e => setError(message(e)))}>Disconnect payment host</button>
      <Store key={address} adapter={adapter} current={current} payer={address} />
    </> : <button disabled={!wallet || connecting} onClick={() => {
      setError('');
      void connect(...permissions).catch(e => setError(message(e)));
    }}>Connect payment host</button>}
    {error && <p role="alert">{error}</p>}
  </>;
}

function App() {
  const current = useRef<Invoice>(undefined);
  const [adapters] = useState(() => [new GottyWalletAdapter({
    hostOrigin,
    getRequestId(transaction, signal) {
      signal.throwIfAborted();
      const invoice = current.current;
      const terms = transaction.payload;
      if (!invoice || terms.senderAddress !== invoice.payer || terms.recipientAddress !== invoice.recipient ||
          terms.faucetId !== invoice.faucetId || terms.amount !== invoice.amount || terms.noteType !== 'public') {
        throw new Error('The transfer terms differ from the saved invoice.');
      }
      return invoice.id;
    },
  })]);
  return <WalletProvider wallets={adapters} autoConnect={false} privateDataPermission={permissions[0]}
    network={permissions[1]} allowedPrivateData={permissions[2]} localStorageKey="gotty-adapter-selection">
    <Checkout adapter={adapters[0]} current={current} />
  </WalletProvider>;
}

createRoot(document.getElementById('root')!).render(<main>
  <header>Miden Testnet</header><h1>Wallet Adapter checkout</h1>
  {hostOrigin && window.parent !== window ? <App /> : <p>Open this checkout from its configured wallet host.</p>}
</main>);
