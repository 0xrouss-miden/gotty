import type { PaymentHostConnection, PaymentRequestStatus, PrivateSendHostConnection, PrivateClaimHostConnection, SwapPaymentHostConnection } from '@gotty/miden/dapp';
import { connectPaymentHost, isPaymentRequestId, toTestnetAccountId, waitForPaymentStatus } from '@gotty/miden/dapp';
import { Transaction } from '@miden-sdk/miden-wallet-adapter-base';
import { privateOrderNonce, readPrivateOrder, type PrivateCheckout } from './swap';
import { acknowledgeDelivery, downloadDelivery, listDeliveries, saveDelivery, type DeliveryRecord } from './delivery';
import '../shared/styles.css';

type PaymentHost = PaymentHostConnection | SwapPaymentHostConnection | PrivateClaimHostConnection | PrivateSendHostConnection;
type PaymentStatus = PaymentRequestStatus;
type OrderHandle = { id: string; account: string; confirmed?: true };
type Purchase = OrderHandle & { recipient: string; faucetId: string; amount: number };
type Order = Purchase | OrderHandle;
const isPurchase = (order: Order): order is Purchase => 'recipient' in order;

const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
const hostOrigin = import.meta.env.VITE_CHECKOUT_HOST_ORIGIN?.trim() || (loopback ? 'http://localhost:5173' : '');
const initialRecipient = import.meta.env.VITE_CHECKOUT_RECIPIENT?.trim() || '';
const requestedMode = new URLSearchParams(location.search).get('mode');
const privateMode: PrivateCheckout | undefined = requestedMode === 'swap' || requestedMode === 'payout' ? requestedMode : undefined;
const payout = privateMode === 'payout';
const delivery = requestedMode === 'delivery';
const price = delivery ? 1_000 : 10_000;
const initialFaucet = import.meta.env.VITE_CHECKOUT_FAUCET_ID || (delivery ? '0x4cbdcaffe75f0a317482224dae6436' : 'mtst1apxtmjhlua0s5vt5sg3ymtnyxclasaf0');
const purchaseKey = (delivery ? 'gotty:checkout:delivery:v1:testnet:' : privateMode ? `gotty:checkout:${privateMode}:v1:testnet:` : 'gotty:checkout:v1:testnet:') + hostOrigin;

const form = document.querySelector<HTMLFormElement>('#purchase')!;
const noteForm = document.querySelector<HTMLFormElement>('#swap-offer')!;
const noteFields = document.querySelector<HTMLFieldSetElement>('#swap-fields')!;
const recipient = document.querySelector<HTMLInputElement>('#recipient')!;
const faucet = document.querySelector<HTMLInputElement>('#faucet')!;
const connect = document.querySelector<HTMLButtonElement>('#connect')!;
const disconnect = document.querySelector<HTMLButtonElement>('#disconnect')!;
const request = document.querySelector<HTMLButtonElement>('#request')!;
const check = document.querySelector<HTMLButtonElement>('#check')!;
const resume = document.querySelector<HTMLButtonElement>('#resume')!;
const startAnother = document.querySelector<HTMLButtonElement>('#new')!;
const error = document.getElementById('error')!;

let host: PaymentHost | undefined;
let lifetime: AbortController | undefined;
let waiting: AbortController | undefined;
let purchase: Order | undefined;
let unsavedConfirmation: Order | undefined;
let status: PaymentStatus | undefined;
let checkedUnknown: Order | undefined;
let reselecting: Order | undefined;
let storageReady = false;
let busy = false;
let filesReady = false;
let savedFiles: DeliveryRecord[] = [];
let localFileView: AbortController | undefined;
let deliveryMessage = '';
const receive = document.querySelector<HTMLButtonElement>('#receive-note')!;
const savedList = document.getElementById('saved-notes')!;

async function updateFiles(account: string, scope: AbortController, onlyOrder?: string) {
  const files = await listDeliveries(hostOrigin, account, scope.signal);
  if (scope.signal.aborted || (scope !== lifetime && scope !== localFileView)) return;
  savedFiles = onlyOrder ? files.filter(file => file.requestId === onlyOrder) : files;
  filesReady = scope === lifetime;
  savedList.replaceChildren();
  for (const { requestId, noteId } of savedFiles) {
    const item = document.createElement('li');
    const id = document.createElement('code');
    id.textContent = noteId;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'secondary';
    button.textContent = 'Download .miden file';
    button.setAttribute('aria-label', 'Download note ' + noteId);
    button.onclick = () => {
      if (scope.signal.aborted) return;
      void downloadDelivery(hostOrigin, { id: requestId, account }, scope.signal).catch(() => {
        if (!scope.signal.aborted) error.textContent = 'Could not open the saved private note in this browser.';
      });
    };
    item.append(id, ' ', button);
    savedList.append(item);
  }
  render();
}

// A saved merchant file can be opened locally even when the payer is offline.
async function openSavedOrder() {
  if (!delivery || lifetime) return;
  localFileView?.abort();
  const view = new AbortController();
  localFileView = view;
  try {
    const order = readPurchase();
    if (order) await updateFiles(order.account, view, order.id);
  } catch { /* The disconnected checkout can still start a wallet connection. */ }
}

const statusText = {
  unknown: 'The host has no verified result for this request. Check again with the same account. If it stays unresolved, compare wallet history with the recipient’s records before paying again.',
  pending: payout ? 'Payout claim pending. You can check this request again.' : 'Payment pending. You can check this request again.',
  denied: payout ? 'Payout claim denied.' : 'Payment denied.',
  expired: payout ? 'Payout claim expired.' : 'Payment request expired.',
  replaced: payout ? 'Another operation replaced this payout claim.' : 'Another operation replaced this payment.',
  confirmed: payout ? 'The host confirmed this claim. Check again for its transaction ID and block.'
    : 'Payment confirmed by the host. Check again for the transaction ID and block.',
  included: delivery ? 'The private payment was included.' : payout ? 'This payout claim was included.' : privateMode === 'swap' ? 'The swap fill was included. The maker can claim the return separately.'
    : 'The public payment transaction was included. Claiming its note is a separate transaction.',
};

function sameOrder(a: Order, b: Order) {
  return a.id === b.id && a.account === b.account && (isPurchase(a) ? isPurchase(b) &&
    a.recipient === b.recipient && a.faucetId === b.faucetId && a.amount === b.amount : !isPurchase(b));
}

function readPurchase(): Order | undefined {
  const raw = sessionStorage.getItem(purchaseKey);
  if (raw === null) return;
  const value = JSON.parse(raw);
  if (!value || !isPaymentRequestId(value.id) || typeof value.account !== 'string' || !value.account) {
    throw new Error('Invalid saved order');
  }
  if (!privateMode && (typeof value.recipient !== 'string' || !value.recipient || typeof value.faucetId !== 'string' || !value.faucetId ||
      !Number.isSafeInteger(value.amount) || value.amount <= 0)) throw new Error('Invalid saved purchase');
  const saved: Order = privateMode ? { id: value.id, account: value.account, ...(value.confirmed === true && { confirmed: true }) } : value;
  if (unsavedConfirmation && sameOrder(saved, unsavedConfirmation)) saved.confirmed = true;
  return saved;
}

function terminalStatus() {
  return status?.status === 'included' || status?.status === 'expired' || status?.status === 'denied' || status?.status === 'replaced';
}

// Keep a proposal confirmation across reloads. A missing reply or a conflicting
// denial cannot make this order resumable. Only a fresh read can supply the block.
function showResult(order: Order, next: PaymentStatus) {
  const saved = readPurchase();
  if (!saved || !sameOrder(saved, order)) throw new Error('Saved order changed');
  if (next.status === 'included' || next.status === 'confirmed') {
    order.confirmed = true;
    if (!saved.confirmed || unsavedConfirmation) {
      try {
        sessionStorage.setItem(purchaseKey, JSON.stringify({ ...saved, confirmed: true }));
        unsavedConfirmation = undefined;
      } catch {
        unsavedConfirmation = order;
        error.textContent = 'Could not save this confirmation. Keep the order ID and receipt before reloading. Check the original payment with the host.';
      }
    }
  } else if (order.confirmed || saved.confirmed) {
    error.textContent = 'The latest reply could not verify the confirmed proposal. Check the original transaction and block with the wallet host.';
    status = { status: 'confirmed' };
    return;
  }
  status = next;
}

function render() {
  const mine = purchase && host?.address === purchase.account ? purchase : undefined;
  const canRequest = Boolean(host && storageReady && (!delivery || (filesReady && initialRecipient)) && !purchase && !busy);
  document.getElementById('account')!.textContent = host?.address ?? 'Disconnected';
  document.getElementById('price')!.textContent = (mine && isPurchase(mine) ? mine.amount : price).toLocaleString('en-US') + ' base units';
  const message = document.getElementById('connection')!;
  if (!hostOrigin) message.textContent = 'Configure VITE_CHECKOUT_HOST_ORIGIN for this deployment.';
  else if (window.parent === window) message.textContent = 'Open this checkout inside the payment host to connect.';
  else if (host && purchase && !mine) message.textContent = 'Reconnect the account that started this purchase to check its status.';
  else if (lifetime && !host) message.textContent = 'Waiting for the host to share the selected account…';
  else message.textContent = host ? '' : 'Connect to request the selected testnet address from the host.';
  connect.disabled = !hostOrigin || window.parent === window || Boolean(lifetime);
  connect.hidden = Boolean(lifetime);
  disconnect.hidden = !lifetime;
  form.hidden = Boolean(privateMode);
  const reselect = Boolean(mine && mine === checkedUnknown && mine === reselecting);
  noteForm.hidden = !privateMode || Boolean(mine && !reselect);
  noteFields.disabled = !canRequest && (!reselect || busy);
  noteForm.querySelector('button')!.textContent = `Share ${reselect ? 'original ' : ''}${payout ? 'payout' : 'offer'} with wallet host`;
  recipient.disabled = faucet.disabled = request.disabled = !canRequest;
  request.hidden = Boolean(mine);
  document.getElementById('tracking')!.hidden = !mine;
  document.getElementById('request-id')!.textContent = mine?.id ?? '';
  document.getElementById('payment-status')!.textContent = status ? statusText[status.status]
    : busy ? 'Waiting for the payment host…' : payout ? 'Your payout request is saved. Check its current status.' : 'A request was saved for this purchase. Check its current status.';
  const receipt = status?.status === 'included' ? status : undefined;
  document.getElementById('receipt')!.hidden = !receipt;
  document.getElementById('tx-id')!.textContent = receipt?.txId ?? '';
  document.getElementById('block')!.textContent = receipt ? String(receipt.block) : '';
  check.disabled = !mine || busy;
  document.getElementById('resume-action')!.hidden = !mine || checkedUnknown !== mine || busy || reselect || Boolean(privateMode && !privateOrderNonce(privateMode, mine.id));
  const saved = mine && savedFiles.find(f => f.requestId === mine.id);
  document.getElementById('delivery')!.hidden = !delivery || !mine;
  document.getElementById('saved-deliveries')!.hidden = !delivery || savedFiles.length === 0;
  document.getElementById('delivery-status')!.textContent = deliveryMessage || (saved?.acknowledged
    ? 'Note saved in this browser. The wallet host acknowledged delivery.' : saved
      ? 'Note saved in this browser. Check delivery with the wallet host.' : 'The wallet host can release the note after funding is included.');
  receive.hidden = Boolean(saved?.acknowledged);
  receive.disabled = !mine || !filesReady || busy || status?.status === 'denied' || status?.status === 'expired' || status?.status === 'replaced';
  startAnother.hidden = !mine || !terminalStatus() || (delivery && status?.status === 'included' && !saved?.acknowledged);
  startAnother.disabled = busy;
}

function showTerms() {
  const mine = purchase && host?.address === purchase.account ? purchase : undefined;
  recipient.value = mine && isPurchase(mine) ? mine.recipient : initialRecipient;
  faucet.value = mine && isPurchase(mine) ? mine.faucetId : initialFaucet;
}

function closeHost() {
  waiting?.abort();
  waiting = undefined;
  localFileView?.abort();
  localFileView = undefined;
  lifetime?.abort();
  host?.close();
  lifetime = undefined;
  host = undefined;
  noteForm.reset();
  purchase = undefined;
  reselecting = undefined;
  status = undefined;
  checkedUnknown = undefined;
  storageReady = false;
  filesReady = false;
  savedFiles = [];
  savedList.replaceChildren();
  deliveryMessage = '';
  busy = false;
  error.textContent = '';
  showTerms();
  render();
}

async function connectHost() {
  if (connect.disabled) return;
  localFileView?.abort();
  localFileView = undefined;
  savedFiles = [];
  savedList.replaceChildren();
  const attempt = new AbortController();
  lifetime = attempt;
  error.textContent = '';
  render();
  try {
    const options = { hostOrigin, signal: attempt.signal };
    const selected = delivery ? await connectPaymentHost({ ...options, requiredFeatures: ['privateP2idSend'], expectedRecipientId: initialRecipient || undefined })
      : privateMode === 'swap' ? await connectPaymentHost({ ...options, requiredFeatures: ['privateSwapFill'] })
      : payout ? await connectPaymentHost({ ...options, requiredFeatures: ['privateP2idClaim'] }) : await connectPaymentHost(options);
    if (attempt.signal.aborted) { selected.close(); return; }
    host = selected;
    function disconnected() {
      if (lifetime !== attempt || attempt.signal.aborted) return;
      closeHost();
      error.textContent = 'The wallet disconnected. Reconnect the same account to check this request.';
      void openSavedOrder();
    }
    if (selected.signal.aborted) { disconnected(); return; }
    selected.signal.addEventListener('abort', disconnected, { once: true, signal: attempt.signal });
    try {
      purchase = readPurchase();
      storageReady = true;
    } catch {
      error.textContent = 'The saved purchase could not be read. Enable session storage or recover the earlier request before paying.';
    }
    if (delivery) {
      try { await updateFiles(selected.address, attempt); }
      catch { if (!attempt.signal.aborted) error.textContent = 'Private notes cannot be saved in this browser. Enable IndexedDB to receive them.'; }
    }
    if (attempt.signal.aborted) return;
    showTerms();
  } catch {
    if (attempt.signal.aborted) return;
    closeHost();
    error.textContent = delivery ? 'The wallet host did not grant private payment and delivery access. Select Pay a merchant privately in the host and reconnect.'
      : payout ? 'The wallet host did not grant private payout access. Select Claim a private payout in the host and reconnect.'
      : privateMode === 'swap' ? 'The wallet host did not grant private SWAP access. Select the private checkout in the host and reconnect.'
      : 'The payment host did not share an account. You can connect again.';
  }
  render();
}

// Keep the manual check available. Only the original request is queried while waiting.
async function followPayment(selected: PaymentHost, order: Order) {
  const scope = new AbortController();
  waiting = scope;
  try {
    const result = await waitForPaymentStatus(async id => {
      const reply = await selected.getPaymentStatus(id);
      if (reply.status === 'confirmed' && !order.confirmed && !scope.signal.aborted && selected === host && order === purchase) {
        showResult(order, reply);
        render();
      }
      return reply;
    }, order.id, { signal: scope.signal });
    if (!scope.signal.aborted && selected === host && order === purchase) { showResult(order, result); render(); }
  } catch {
    if (!scope.signal.aborted && selected === host && order === purchase) {
      error.textContent = 'The result is still unverified. Check this request again.';
    }
  } finally { if (waiting === scope) waiting = undefined; }
}

async function track(action: 'new' | 'check' | 'resume', readResult: () => Promise<PaymentStatus>) {
  waiting?.abort();
  const active = lifetime;
  const submitted = action === 'new' ? purchase : undefined;
  reselecting = undefined;
  noteForm.reset();
  checkedUnknown = undefined;
  error.textContent = '';
  busy = true;
  render();
  try {
    const next = await readResult();
    if (active === lifetime && purchase && status?.status !== 'included') {
      showResult(purchase, next);
      if (action === 'check' && status?.status === 'unknown') checkedUnknown = purchase;
      if (host && purchase && (next.status === 'pending' || next.status === 'confirmed')) void followPayment(host, purchase);
    }
  } catch (failure) {
    if (active !== lifetime) return;
    const code = failure instanceof Error && 'code' in failure ? failure.code : undefined;
    if (code === 'note_unavailable' && payout && action !== 'check') {
      error.textContent = 'This payout is unavailable to claim. Check delivery with the sender, then check this request before sharing the original file again.';
    } else if (code === 'disconnected') {
      closeHost();
      error.textContent = 'The wallet disconnected. Reconnect the same account to check this request.';
    } else if (submitted && code === 'invalid_request') {
      try {
        const saved = readPurchase();
        if (saved && saved.id !== submitted.id) {
          purchase = saved;
          showTerms();
          error.textContent = 'This tab is tracking a different purchase. Check its saved request.';
        } else {
          if (saved) sessionStorage.removeItem(purchaseKey);
          purchase = undefined;
          error.textContent = payout ? 'The wallet host rejected the payout details. Check the original file, note ID, asset issuer and amount.'
            : privateMode === 'swap' ? 'The wallet host rejected the offer. Check the file, offer ID and asset terms.'
            : 'The host rejected the payment details before wallet approval. Check the recipient and asset issuer.';
        }
        status = undefined;
      } catch {
        error.textContent = 'The host rejected the payment details. The saved request could not be cleared from this tab.';
      }
    } else error.textContent = 'Could not get a payment result. Check this request again, or reconnect to the host.';
  } finally {
    if (active === lifetime) { busy = false; render(); }
  }
}

function sendOrder(selected: PaymentHost, order: Purchase) {
  const transaction = Transaction.createSendTransaction(order.account, order.recipient, order.faucetId, delivery ? 'private' : 'public', order.amount);
  if (delivery) {
    if (!('requestPrivatePayment' in selected)) throw new Error('Private merchant payments were not enabled by this host.');
    return selected.requestPrivatePayment(order.id, transaction);
  }
  return selected.requestPayment(order.id, transaction);
}

function submitOrder(order: Order, submit: () => Promise<PaymentStatus>) {
  error.textContent = '';
  if (!isPaymentRequestId(order.id)) { error.textContent = 'Choose a valid payment request ID.'; return; }
  try {
    // Two checkouts in the same tab share session storage.
    purchase = readPurchase();
    if (purchase) { showTerms(); render(); return; }
    // Save the invoice before the host can receive it. A reload will only query this ID.
    sessionStorage.setItem(purchaseKey, JSON.stringify(order));
  } catch {
    error.textContent = 'Could not save this purchase in the tab. Enable session storage before requesting payment.';
    return;
  }
  purchase = order;
  deliveryMessage = '';
  void track('new', submit);
}

form.addEventListener('submit', event => {
  event.preventDefault();
  const selected = host;
  if (privateMode || !selected || !storageReady || purchase || busy) return;
  recipient.value = recipient.value.trim();
  faucet.value = faucet.value.trim();
  if (!form.reportValidity()) return;
  if (delivery && (!filesReady || !initialRecipient || recipient.value !== initialRecipient || !/^0x[0-9a-f]{30}$/i.test(faucet.value))) {
    error.textContent = 'Set the merchant recipient and enter a 15-byte hexadecimal token issuer.';
    return;
  }
  try { toTestnetAccountId(recipient.value); toTestnetAccountId(faucet.value); }
  catch {
    error.textContent = 'Enter a Miden testnet address (mtst1…) or 15-byte hexadecimal account ID for the recipient and asset issuer.';
    return;
  }

  const order = { id: crypto.randomUUID(), account: selected.address, recipient: recipient.value, faucetId: faucet.value, amount: price };
  submitOrder(order, () => sendOrder(selected, order));
});

async function submitNote() {
  const selected = host;
  const active = lifetime;
  const previous = purchase;
  if (!privateMode || !selected || !active || !storageReady || busy || !noteForm.reportValidity()) return;
  const submit = privateMode === 'swap' && 'requestSwapFill' in selected ? selected.requestSwapFill
    : payout && 'requestPrivateClaim' in selected ? selected.requestPrivateClaim : undefined;
  if (!submit) return;
  if (previous && (previous !== reselecting || previous !== checkedUnknown || previous.account !== selected.address)) return;
  const nonce = previous ? privateOrderNonce(privateMode, previous.id) : crypto.randomUUID();
  if (!nonce) return;
  const data = new FormData(noteForm);
  busy = true;
  error.textContent = '';
  render();
  try {
    const { transaction, id } = await readPrivateOrder(privateMode, data, selected.address, hostOrigin, nonce);
    if (active.signal.aborted || host !== selected) return;
    if (previous) {
      const saved = readPurchase();
      if (previous.id !== id || saved?.id !== id || saved.confirmed || saved.account !== selected.address) {
        throw new Error('The saved order, private file or terms differ. Check the order status again before resuming.');
      }
      await track('resume', () => submit(id, transaction));
    } else {
      busy = false;
      noteForm.reset();
      submitOrder({ id, account: selected.address }, () => submit(id, transaction));
    }
  } catch (failure) {
    if (active.signal.aborted || host !== selected) return;
    if (previous) {
      checkedUnknown = reselecting = undefined;
      noteForm.reset();
    }
    error.textContent = failure instanceof Error ? failure.message : 'Could not read the selected file.';
  } finally {
    if (active === lifetime && (previous || !purchase)) { busy = false; render(); }
  }
}

check.addEventListener('click', () => {
  const selected = host;
  const order = purchase;
  if (!selected || !order || selected.address !== order.account || busy) return;
  void track('check', () => selected.getPaymentStatus(order.id));
});

resume.addEventListener('click', () => {
  const selected = host;
  const order = purchase;
  if (!selected || !order || checkedUnknown !== order || selected.address !== order.account || busy) return;
  try {
    const saved = readPurchase();
    if (!saved || saved.confirmed || !sameOrder(saved, order)) {
      throw new Error('Saved purchase changed');
    }
  } catch {
    checkedUnknown = undefined;
    error.textContent = 'Could not verify the saved purchase. Check your payment history before continuing.';
    render();
    return;
  }
  if (isPurchase(order)) {
    void track('resume', () => sendOrder(selected, order));
  } else if (privateMode && privateOrderNonce(privateMode, order.id)) {
    reselecting = order;
    noteForm.reset();
    render();
    noteForm.querySelector('input')?.focus();
  }
});

startAnother.addEventListener('click', () => {
  if (!host || !purchase || host.address !== purchase.account || busy || !terminalStatus()) return;
  try {
    const previous = readPurchase();
    if (previous && sameOrder(previous, purchase)) sessionStorage.removeItem(purchaseKey);
    unsavedConfirmation = undefined;
    purchase = readPurchase();
  } catch {
    error.textContent = 'Could not clear the previous purchase from this tab.';
    return;
  }
  status = undefined;
  deliveryMessage = '';
  error.textContent = '';
  showTerms();
  render();
});

async function receiveNote() {
  const selected = host, order = purchase, scope = lifetime;
  if (!delivery || !selected || !('receivePrivatePayment' in selected) || !order || !scope || order.account !== selected.address || receive.disabled) return;
  busy = true;
  error.textContent = '';
  deliveryMessage = '';
  render();
  try {
    const verifyOrder = () => {
      const current = readPurchase();
      if (!current || !isPurchase(current) || !isPurchase(order) || current.id !== order.id || current.account !== order.account ||
          current.amount !== order.amount || current.faucetId !== order.faucetId || current.recipient !== order.recipient) {
        throw new Error('The saved private payment order changed.');
      }
    };
    verifyOrder();
    const result = await selected.receivePrivatePayment(order.id, async (file, signal) => {
      if (host !== selected || lifetime !== scope || purchase !== order) throw new Error('This private delivery was closed.');
      verifyOrder();
      await saveDelivery(hostOrigin, order, file, signal);
      verifyOrder();
    });
    scope.signal.throwIfAborted();
    if (host !== selected || purchase !== order) return;
    if (result.state === 'acknowledged') {
      if (!await acknowledgeDelivery(hostOrigin, order, scope.signal)) {
        deliveryMessage = 'The host acknowledged delivery. Recover the private file from the browser that received it.';
      }
    } else {
      deliveryMessage = result.state === 'awaiting-funding' ? 'Funding has not been verified yet. Check the payment status.'
        : 'Delivery was not acknowledged. You can try receiving this same note again.';
    }
  } catch (failure) {
    if (lifetime === scope) {
      deliveryMessage = failure instanceof Error && 'code' in failure && failure.code === 'denied'
        ? 'The wallet holder declined delivery. You can request the same note again.'
        : 'Delivery was interrupted. You can try receiving this same note again.';
    }
  } finally {
    if (lifetime === scope) {
      try { await updateFiles(selected.address, scope); }
      catch { if (lifetime === scope) error.textContent = 'Could not read the private notes saved in this browser.'; }
      if (lifetime === scope) { busy = false; render(); }
    }
  }
}

connect.addEventListener('click', () => void connectHost());
noteForm.addEventListener('submit', event => {
  event.preventDefault();
  void submitNote();
});
receive.addEventListener('click', () => void receiveNote());
disconnect.addEventListener('click', () => { closeHost(); void openSavedOrder(); });
window.addEventListener('pagehide', closeHost);
document.getElementById('host-origin')!.textContent = hostOrigin || 'Unconfigured';
if (delivery) {
  document.getElementById('purchase-title')!.textContent = 'Private merchant payment';
  request.textContent = 'Request private payment';
  if (!initialRecipient) error.textContent = 'Set VITE_CHECKOUT_RECIPIENT to the merchant’s Miden testnet account.';
}
if (privateMode) {
  document.getElementById('purchase-title')!.textContent = payout ? 'Claim a private payout' : 'Accept a private SWAP offer';
  startAnother.textContent = payout ? 'Start another payout' : 'Start another swap';
  resume.textContent = payout ? 'Reselect the original payout' : 'Reselect the original offer';
  document.getElementById('resume-hint')!.textContent = 'If the host lost its saved data, check your wallet history before sharing the original file again.';
  if (payout) {
    document.getElementById('account-label')!.textContent = 'Receiving account';
    document.getElementById('private-note-legend')!.textContent = 'Payout from the sender';
    document.getElementById('private-file-label')!.textContent = 'Private payout file (.miden, up to 64 KiB)';
    document.getElementById('private-id-label')!.textContent = 'Original payout note ID';
  }
}
recipient.readOnly = delivery || Boolean(initialRecipient);
faucet.readOnly = Boolean(import.meta.env.VITE_CHECKOUT_FAUCET_ID);
showTerms();
render();
void openSavedOrder();
