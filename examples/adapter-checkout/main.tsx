import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { createRoot } from 'react-dom/client';
import { AllowedPrivateData, PrivateDataPermission, SendTransaction, Transaction, WalletAdapterNetwork } from '@miden-sdk/miden-wallet-adapter-base';
import { WalletProvider, useWallet } from '@miden-sdk/miden-wallet-adapter-react';
import { GottyPaymentStatusError, GottyWalletAdapter, type GottyPaymentTransaction, type GottyPrivatePaymentTransaction } from '@gotty/miden/wallet-adapter';
import { toTestnetAccountId } from '@gotty/miden/dapp';
import { invoiceSelection, privateDeliveryKey, privatePayments, readInvoice, readInvoices, recordOutput, recordStatus, sameTerms, saveInvoice, type Invoice } from './invoices';
import { readDelivery } from '../checkout/delivery';
import { InvoiceDelivery } from './InvoiceDelivery';
import { InvoiceStatus } from './InvoiceStatus';
import { FungibleBalances } from './FungibleBalances';
import { PayoutCheckout, type PayoutReservation } from './PayoutCheckout';
import '../shared/styles.css';

const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
const hostOrigin = import.meta.env.VITE_CHECKOUT_HOST_ORIGIN?.trim() || (loopback ? 'http://localhost:5173' : '');
const recipient = import.meta.env.VITE_CHECKOUT_RECIPIENT?.trim();
const faucetId = import.meta.env.VITE_CHECKOUT_FAUCET_ID?.trim() || '0x4cbdcaffe75f0a317482224dae6436';
const mode = new URLSearchParams(location.search).get('mode');
const readOutputs = mode === 'outputs';
const readAssets = mode === 'assets';
const privateSend = mode === 'delivery';
const privateRecipient = privateSend ? recipient : undefined;
const invoiceDatabase = privateSend ? privatePayments : undefined;
const title = 'Day pass';
const amount = 1_000;
const permissions = [PrivateDataPermission.UponRequest, WalletAdapterNetwork.Testnet, readAssets ? AllowedPrivateData.Assets : AllowedPrivateData.None] as const;
type Props = { adapter: GottyWalletAdapter; current: RefObject<Invoice | undefined> };
const message = (error: unknown) => error instanceof Error ? error.message : 'The wallet request could not be completed.';
const sameAddress = (a: string, b: string) => toTestnetAccountId(a) === toTestnetAccountId(b);

function Store({ adapter, current, payer }: Props & { payer: string }) {
  const { requestTransaction, requestSend, waitForTransaction } = useWallet();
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
  const canPay = privateSend ? !!requestSend && !!adapter.receivePrivatePayment : !!requestTransaction;

  useEffect(() => {
    let open = true;
    active.current = true;
    void readInvoices(hostOrigin, payer, invoiceDatabase, privateRecipient).then(rows => {
      if (!open) return;
      setInvoices(rows);
      const remembered = invoiceSelection(hostOrigin, payer, undefined, 'payment', privateRecipient);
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
    invoiceSelection(hostOrigin, payer, id, 'payment', privateRecipient);
    select(id);
  }

  async function refreshList(invoice: Invoice) {
    const rows = await readInvoices(hostOrigin, payer, invoiceDatabase, privateRecipient);
    if (live()) { setInvoices(rows); selectInvoice(invoice.id); }
  }

  async function submit(invoice: Invoice) {
    if (!canPay || !live()) return;
    current.current = invoice;
    try {
      const txId = privateSend
        ? await requestSend!(new SendTransaction(invoice.payer, invoice.recipient, invoice.faucetId, 'private', invoice.amount))
        : await requestTransaction!(Transaction.createSendTransaction(invoice.payer, invoice.recipient, invoice.faucetId, 'public', invoice.amount));
      await recordStatus(invoice, { status: 'confirmed' }, txId, invoiceDatabase);
      if (live()) await recordStatus(invoice, await adapter.getPaymentStatus(invoice.id), undefined, invoiceDatabase);
    } catch (failure) {
      if (failure instanceof GottyPaymentStatusError && failure.requestId === invoice.id) {
        await recordStatus(invoice, { status: failure.status }, undefined, invoiceDatabase);
      } else {
        throw failure;
      }
    } finally {
      if (current.current === invoice) current.current = undefined;
      await refreshList(invoice);
    }
  }

  async function pay() {
    if (!canPay || !recipient || !ready || (selected && !creating)) return;
    const invoice: Invoice = { id: crypto.randomUUID(), host: hostOrigin, payer, title, recipient, faucetId,
      amount, createdAt: Date.now(), status: { status: 'unknown' } };
    await saveInvoice(invoice, invoiceDatabase);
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
    await recordStatus(invoice, status, undefined, invoiceDatabase);
    await refreshList(invoice);
    if (live() && status.status === 'unknown') setCheckedUnknown(invoice);
  }

  const showNew = ready && (creating || invoices.length === 0);
  const terminal = selected && (selected.transactionId || ['included', 'expired', 'replaced', 'denied'].includes(selected.status.status));
  const resumable = selected && checkedUnknown && sameTerms(selected, checkedUnknown) && !selected.transactionId &&
    selected.status.status === 'unknown';
  const terms = showNew ? { title, recipient, faucetId, amount } : selected;
  const startAnother = () => { setCreating(true); setCheckedUnknown(undefined); setError(''); };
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
    {showNew && <button disabled={busy || !recipient || !canPay} onClick={() => void run(pay)}>{privateSend ? 'Pay privately for day pass' : 'Pay for day pass'}</button>}
    {showNew && !recipient && <p role="alert">Configure VITE_CHECKOUT_RECIPIENT for this checkout.</p>}
    {!showNew && selected && <>
      <dl>
        <dt>Invoice ID</dt><dd><code>{selected.id}</code></dd>
        <dt>Payment status</dt><InvoiceStatus key={selected.id} invoice={selected} adapter={adapter} database={invoiceDatabase}
          busy={busy} refresh={() => refreshList(selected)} />
        {selected.transactionId && <><dt>Transaction ID</dt><dd><code>{selected.transactionId}</code></dd></>}
        {selected.status.status === 'included' && <><dt>Included in block</dt><dd>{selected.status.block}</dd></>}
        {readOutputs && selected.noteId && <><dt>Public payment note ID</dt><dd><code>{selected.noteId}</code></dd></>}
      </dl>
      <div className="actions">
        <button disabled={busy} onClick={() => void run(() => check(selected))}>Check invoice status</button>
        {readOutputs && waitForTransaction && selected.transactionId && !selected.noteId &&
          <button className="secondary" disabled={busy} onClick={() => void run(() => viewNote(selected))}>View public payment note</button>}
        {resumable && !privateSend && <button className="secondary" disabled={busy} onClick={() => void run(() => submit(selected))}>Resume this invoice</button>}
        {terminal && (!privateSend || !selected.transactionId) && <button className="secondary" disabled={busy} onClick={startAnother}>Start another purchase</button>}
      </div>
      {privateRecipient && <InvoiceDelivery key={selected.id} invoice={selected} host={hostOrigin} payer={payer} recipient={privateRecipient} adapter={adapter} busy={busy} run={run}
        startAnother={startAnother} resume={resumable ? () => submit(selected) : undefined} />}
      {resumable && <p>If the wallet host’s records were cleared or changed, check wallet history before resuming this invoice.</p>}
    </>}
    {error && <p role="alert">{error}</p>}
  </section>;
}

function Checkout({ name, children }: { name: GottyWalletAdapter['name']; children(address: string): ReactNode }) {
  const { wallet, address, connected, connecting, disconnecting, select, connect, disconnect } = useWallet();
  const [error, setError] = useState('');
  // Selecting the sole configured adapter does not connect or request an address.
  useEffect(() => { if (!wallet) select(name); }, [name, select, wallet]);
  return <>
    {connected && address ? <>
      <button className="secondary" disabled={disconnecting} onClick={() => void disconnect().catch(e => setError(message(e)))}>{readAssets ? 'Disconnect Miden account' : 'Disconnect payment host'}</button>
      {children(address)}
    </> : <button disabled={!wallet || connecting} onClick={() => {
      setError('');
      void connect(...permissions).catch(failure => setError(privateRecipient
        ? `${message(failure)} Use Gotty 0.15 or later on the wallet host and configure its merchant recipient as ${privateRecipient}.`
        : readAssets ? `${message(failure)} Use a wallet host that supports on-demand fungible balances and share the address again.` : message(failure)));
    }}>{readAssets ? 'Connect Miden account' : 'Connect payment host'}</button>}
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
  async function reserveInvoice(transaction: GottyPaymentTransaction | GottyPrivatePaymentTransaction, signal: AbortSignal) {
    signal.throwIfAborted();
    const invoice = current.current;
    const terms = transaction.payload;
    if (!invoice || !sameAddress(terms.senderAddress, invoice.payer) || !sameAddress(terms.recipientAddress, invoice.recipient) ||
        (privateRecipient && !sameAddress(invoice.recipient, privateRecipient)) ||
        terms.faucetId !== invoice.faucetId || terms.amount !== invoice.amount || terms.noteType !== (privateSend ? 'private' : 'public')) {
      throw new Error('The transfer terms differ from the saved invoice.');
    }
    const delivery = privateSend ? privateDeliveryKey(invoice) : undefined;
    const [saved, original] = await Promise.all([
      readInvoice(invoice, invoiceDatabase),
      delivery ? readDelivery(delivery.scope, delivery.order, signal) : undefined,
    ]);
    signal.throwIfAborted();
    if (original) throw new Error('The original note is already saved. Check this invoice for its funding receipt.');
    if (current.current !== invoice || !saved || !sameTerms(invoice, saved) || saved.transactionId || saved.status.status !== 'unknown') {
      throw new Error('The saved invoice changed. Check its status before continuing.');
    }
    return invoice.id;
  }
  const [setup] = useState(() => {
    try {
      if (readAssets) return { view: 'assets' as const, adapters: [new GottyWalletAdapter({ hostOrigin, fungibleAssets: true })] };
      return { view: 'payment' as const, adapters: [new GottyWalletAdapter({
        hostOrigin,
        privateP2idSend: privateRecipient ? { recipientId: privateRecipient, getRequestId: reserveInvoice } : undefined,
        privateP2idClaim: mode === 'payout' ? {
          getRequestId(claim, signal) {
            if (!reservation.current) throw new Error('Select the payout and its original note file first.');
            return reservation.current(claim, signal);
          },
        } : undefined,
        publicPaymentOutput: readOutputs ? { findInvoice } : undefined,
        getRequestId: reserveInvoice,
      })] };
    } catch (failure) { return { error: message(failure) }; }
  });
  if (!setup.adapters) return <p role="alert">Check the wallet host and merchant recipient configuration. {setup.error}</p>;
  const { adapters } = setup;
  return <WalletProvider wallets={adapters} autoConnect={false} privateDataPermission={permissions[0]}
    network={permissions[1]} allowedPrivateData={permissions[2]} localStorageKey="gotty-adapter-selection">
    <Checkout name={adapters[0].name}>{address => setup.view === 'assets' ? <FungibleBalances key={address} account={address} /> :
      mode === 'payout' ? <PayoutCheckout key={address} host={hostOrigin} address={address} adapter={setup.adapters[0]} reservation={reservation} /> :
      <Store key={address} adapter={setup.adapters[0]} current={current} payer={address} />}</Checkout>
  </WalletProvider>;
}

createRoot(document.getElementById('root')!).render(<main>
  <header>Miden Testnet</header><h1>Wallet Adapter checkout</h1>
  {privateSend && !recipient ? <p role="alert">Set VITE_CHECKOUT_RECIPIENT to the merchant’s Miden account.</p>
    : hostOrigin && window.parent !== window ? <App /> : <p>Open this checkout from its configured wallet host.</p>}
</main>);
