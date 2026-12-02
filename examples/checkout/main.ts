import type { PaymentHostConnection, PaymentRequestStatus, SwapPaymentHostConnection } from '@gotty/miden/dapp';
import { Transaction } from '@miden-sdk/miden-wallet-adapter-base';
import { readSwapOffer, swapOrderNonce } from './swap';
import '../shared/styles.css';

type PaymentHost = PaymentHostConnection | SwapPaymentHostConnection;
type PaymentStatus = PaymentRequestStatus;
type OrderHandle = { id: string; account: string };
type Purchase = OrderHandle & { recipient: string; faucetId: string; amount: number };
type Order = Purchase | OrderHandle;
const isPurchase = (order: Order): order is Purchase => 'recipient' in order;

const price = 10_000;
const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
const hostOrigin = import.meta.env.VITE_CHECKOUT_HOST_ORIGIN?.trim() || (loopback ? 'http://localhost:5173' : '');
const initialRecipient = import.meta.env.VITE_CHECKOUT_RECIPIENT || '';
const initialFaucet = import.meta.env.VITE_CHECKOUT_FAUCET_ID || 'mtst1apxtmjhlua0s5vt5sg3ymtnyxclasaf0';
const swapMode = new URLSearchParams(location.search).get('mode') === 'swap';
const purchaseKey = (swapMode ? 'gotty:checkout:swap:v1:testnet:' : 'gotty:checkout:v1:testnet:') + hostOrigin;
const testnetId = /^(?:mtst1[023456789acdefghjklmnpqrstuvwxyz]{6,100}|0[xX][0-9a-fA-F]{30})$/;

const form = document.querySelector<HTMLFormElement>('#purchase')!;
const swapForm = document.querySelector<HTMLFormElement>('#swap-offer')!;
const swapFields = document.querySelector<HTMLFieldSetElement>('#swap-fields')!;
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
let purchase: Order | undefined;
let status: PaymentStatus | undefined;
let checkedUnknown: Order | undefined;
let reselecting: Order | undefined;
let storageReady = false;
let busy = false;

const statusText = {
  unknown: 'The host has no verified result for this request. Check again with the same account.',
  pending: 'Payment pending. You can check this request again.',
  denied: 'Payment denied.',
  expired: 'Payment request expired.',
  replaced: 'Another operation replaced this payment.',
  confirmed: 'Payment confirmed by the host. Check again for the transaction ID and block.',
  included: swapMode ? 'The swap fill was included. The maker can claim the return separately.'
    : 'The public payment transaction was included. Claiming its note is a separate transaction.',
};

function readPurchase(): Order | undefined {
  const saved = sessionStorage.getItem(purchaseKey);
  if (saved === null) return;
  const value = JSON.parse(saved);
  if (!value || typeof value.id !== 'string' || !value.id || typeof value.account !== 'string' || !value.account) {
    throw new Error('Invalid saved order');
  }
  if (swapMode) return { id: value.id, account: value.account };
  if (typeof value.recipient !== 'string' || !value.recipient || typeof value.faucetId !== 'string' || !value.faucetId ||
      !Number.isSafeInteger(value.amount) || value.amount <= 0) throw new Error('Invalid saved purchase');
  return value;
}

function terminalStatus() {
  return status?.status === 'included' || status?.status === 'expired' || status?.status === 'denied' || status?.status === 'replaced';
}

function render() {
  const mine = purchase && host?.address === purchase.account ? purchase : undefined;
  const canRequest = Boolean(host && storageReady && !purchase && !busy);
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
  form.hidden = swapMode;
  const reselect = Boolean(mine && mine === checkedUnknown && mine === reselecting);
  swapForm.hidden = !swapMode || Boolean(mine && !reselect);
  swapFields.disabled = !canRequest && (!reselect || busy);
  swapForm.querySelector('button')!.textContent = reselect ? 'Share original offer with wallet host' : 'Share offer with wallet host';
  recipient.disabled = faucet.disabled = request.disabled = !canRequest;
  request.hidden = Boolean(mine);
  document.getElementById('tracking')!.hidden = !mine;
  document.getElementById('request-id')!.textContent = mine?.id ?? '';
  document.getElementById('payment-status')!.textContent = status ? statusText[status.status]
    : busy ? 'Waiting for the payment host…' : 'A request was saved for this purchase. Check its current status.';
  const receipt = status?.status === 'included' ? status : undefined;
  document.getElementById('receipt')!.hidden = !receipt;
  document.getElementById('tx-id')!.textContent = receipt?.txId ?? '';
  document.getElementById('block')!.textContent = receipt ? String(receipt.block) : '';
  check.disabled = !mine || busy;
  document.getElementById('resume-action')!.hidden = !mine || checkedUnknown !== mine || busy || reselect || (swapMode && !swapOrderNonce(mine.id));
  startAnother.hidden = !mine || !terminalStatus();
  startAnother.disabled = busy;
}

function showTerms() {
  const mine = purchase && host?.address === purchase.account ? purchase : undefined;
  recipient.value = mine && isPurchase(mine) ? mine.recipient : initialRecipient;
  faucet.value = mine && isPurchase(mine) ? mine.faucetId : initialFaucet;
}

function closeHost() {
  lifetime?.abort();
  host?.close();
  lifetime = undefined;
  host = undefined;
  swapForm.reset();
  purchase = undefined;
  reselecting = undefined;
  status = undefined;
  checkedUnknown = undefined;
  storageReady = false;
  busy = false;
  error.textContent = '';
  showTerms();
  render();
}

connect.addEventListener('click', async () => {
  if (connect.disabled) return;
  const attempt = new AbortController();
  lifetime = attempt;
  error.textContent = '';
  render();
  try {
    const { connectPaymentHost } = await import('@gotty/miden/dapp');
    attempt.signal.throwIfAborted();
    const options = { hostOrigin, signal: attempt.signal };
    const selected = swapMode ? await connectPaymentHost({ ...options, requiredFeatures: ['privateSwapFill'] })
      : await connectPaymentHost(options);
    if (attempt.signal.aborted) { selected.close(); return; }
    host = selected;
    try {
      purchase = readPurchase();
      storageReady = true;
    } catch {
      error.textContent = 'The saved purchase could not be read. Enable session storage or recover the earlier request before paying.';
    }
    showTerms();
  } catch {
    if (attempt.signal.aborted) return;
    closeHost();
    error.textContent = swapMode ? 'The wallet host did not grant private SWAP access. Select the private checkout in the host and reconnect.'
      : 'The payment host did not share an account. You can connect again.';
  }
  render();
});

async function track(action: 'new' | 'check' | 'resume', readResult: () => Promise<PaymentStatus>) {
  const active = lifetime;
  const submitted = action === 'new' ? purchase : undefined;
  reselecting = undefined;
  swapForm.reset();
  checkedUnknown = undefined;
  error.textContent = '';
  busy = true;
  render();
  try {
    const next = await readResult();
    if (active === lifetime && status?.status !== 'included') {
      status = next;
      if (action === 'check' && next.status === 'unknown') checkedUnknown = purchase;
    }
  } catch (failure) {
    if (active !== lifetime) return;
    if (submitted && failure instanceof Error && 'code' in failure && failure.code === 'invalid_request') {
      try {
        const saved = readPurchase();
        if (saved && saved.id !== submitted.id) {
          purchase = saved;
          showTerms();
          error.textContent = 'This tab is tracking a different purchase. Check its saved request.';
        } else {
          if (saved) sessionStorage.removeItem(purchaseKey);
          purchase = undefined;
          error.textContent = swapMode ? 'The wallet host rejected the offer. Check the file, offer ID and asset terms.'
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
  const transaction = Transaction.createSendTransaction(order.account, order.recipient, order.faucetId, 'public', order.amount);
  return selected.requestPayment(order.id, transaction);
}

function submitOrder(order: Order, submit: () => Promise<PaymentStatus>) {
  error.textContent = '';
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
  void track('new', submit);
}

form.addEventListener('submit', event => {
  event.preventDefault();
  const selected = host;
  if (swapMode || !selected || !storageReady || purchase || busy) return;
  recipient.value = recipient.value.trim();
  faucet.value = faucet.value.trim();
  if (!form.reportValidity()) return;
  if (!testnetId.test(recipient.value) || !testnetId.test(faucet.value)) {
    error.textContent = 'Enter a Miden testnet address (mtst1…) or 15-byte hexadecimal account ID for the recipient and asset issuer.';
    return;
  }

  const order = { id: crypto.randomUUID(), account: selected.address, recipient: recipient.value, faucetId: faucet.value, amount: price };
  submitOrder(order, () => sendOrder(selected, order));
});

swapForm.addEventListener('submit', async event => {
  event.preventDefault();
  const selected = host;
  const active = lifetime;
  const previous = purchase;
  if (!swapMode || !selected || !('requestSwapFill' in selected) || !active || !storageReady || busy || !swapForm.reportValidity()) return;
  if (previous && (previous !== reselecting || previous !== checkedUnknown || previous.account !== selected.address)) return;
  const nonce = previous ? swapOrderNonce(previous.id) : crypto.randomUUID();
  if (!nonce) return;
  const data = new FormData(swapForm);
  busy = true;
  error.textContent = '';
  render();
  try {
    const { transaction, id } = await readSwapOffer(data, testnetId, selected.address, hostOrigin, nonce);
    if (active.signal.aborted || host !== selected) return;
    if (previous) {
      const saved = readPurchase();
      if (previous.id !== id || saved?.id !== id || saved.account !== selected.address) {
        throw new Error('The saved order, offer file or terms differ. Check the order status again before resuming.');
      }
      await track('resume', () => selected.requestSwapFill(id, transaction));
    } else {
      busy = false;
      swapForm.reset();
      submitOrder({ id, account: selected.address }, () => selected.requestSwapFill(id, transaction));
    }
  } catch (failure) {
    if (active.signal.aborted || host !== selected) return;
    if (previous) {
      checkedUnknown = reselecting = undefined;
      swapForm.reset();
    }
    error.textContent = failure instanceof Error ? failure.message : 'Could not read the selected offer.';
  } finally {
    if (active === lifetime && (previous || !purchase)) { busy = false; render(); }
  }
});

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
    if (!saved || saved.id !== order.id || saved.account !== order.account || (isPurchase(order) &&
        (!isPurchase(saved) || saved.recipient !== order.recipient || saved.faucetId !== order.faucetId || saved.amount !== order.amount))) {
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
  } else if (swapMode && swapOrderNonce(order.id)) {
    reselecting = order;
    swapForm.reset();
    render();
    swapForm.querySelector('input')?.focus();
  }
});

startAnother.addEventListener('click', () => {
  if (!host || !purchase || host.address !== purchase.account || busy || !terminalStatus()) return;
  try {
    if (readPurchase()?.id === purchase.id) sessionStorage.removeItem(purchaseKey);
    purchase = readPurchase();
  } catch {
    error.textContent = 'Could not clear the previous purchase from this tab.';
    return;
  }
  status = undefined;
  error.textContent = '';
  showTerms();
  render();
});

disconnect.addEventListener('click', closeHost);
window.addEventListener('pagehide', closeHost);
document.getElementById('host-origin')!.textContent = hostOrigin || 'Unconfigured';
if (swapMode) {
  document.getElementById('purchase-title')!.textContent = 'Accept a private SWAP offer';
  startAnother.textContent = 'Start another swap';
  resume.textContent = 'Reselect the original offer';
  document.getElementById('resume-hint')!.textContent = 'If the host lost its saved data, check your wallet history before sharing the original offer again.';
}
recipient.readOnly = Boolean(initialRecipient);
faucet.readOnly = Boolean(import.meta.env.VITE_CHECKOUT_FAUCET_ID);
showTerms();
render();
