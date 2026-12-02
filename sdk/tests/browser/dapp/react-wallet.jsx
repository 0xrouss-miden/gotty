import { createRoot } from 'react-dom/client';
import React, { useEffect } from 'react';
import { PrivateDataPermission, AllowedPrivateData, Transaction, WalletAdapterNetwork } from '@miden-sdk/miden-wallet-adapter-base';
import { WalletProvider, useWallet } from '@miden-sdk/miden-wallet-adapter-react';
import * as adapters from '@gotty/miden/wallet-adapter';
import { issuer, recipient, sender } from './accounts.js';
import { payoutId } from './payout.js';

const scope = [PrivateDataPermission.UponRequest, WalletAdapterNetwork.Testnet, AllowedPrivateData.None];
const query = new URL(location.href).searchParams;
const payoutOrder = query.get('payout');
const privateOrder = query.get('privateSend');
const reservations = [];
const wallet = new adapters.GottyWalletAdapter({
  hostOrigin: query.get('host'),
  publicPaymentOutput: query.has('outputs') ? { findInvoice: () => undefined } : undefined,
  privateP2idClaim: payoutOrder ? { getRequestId(claim) { reservations.push({ ...claim }); return payoutOrder; } } : undefined,
  privateP2idSend: privateOrder ? { recipientId: query.get('pin') ?? recipient.id, getRequestId(transaction) {
    localStorage.setItem('test-private-invoice:' + privateOrder, JSON.stringify(transaction));
    return privateOrder;
  } } : undefined,
  getRequestId() {
    if (query.has('outputs')) return 'checkout-output';
    throw Error('Restoring an address must never request payment.');
  },
});
// The merchant already has its order ID. Its exact bytes are supplied again by the caller after reload.
if (payoutOrder) window.payout = {
  reservations, status: () => wallet.getPaymentStatus(payoutOrder),
  transaction(encoded) {
    const bytes = Uint8Array.from(atob(encoded), char => char.charCodeAt(0));
    return Transaction.createConsumeTransaction(issuer.address, payoutId, 'private', 211, bytes);
  },
  failure(error) {
    const Type = adapters[error.name];
    return { name: error.name, exported: typeof Type === 'function' && error instanceof Type,
      ...(error.requestId && { requestId: error.requestId }), ...(error.status && { status: error.status }) };
  },
};
if (privateOrder) window.privateTransaction = (to = recipient.address) =>
  Transaction.createSendTransaction(sender.address, to, issuer.id, 'private', 211);

function Checkout() {
  const context = useWallet();
  const { address, connected, wallet: selected, select, connect } = context;
  useEffect(() => { window.checkoutWallet = context; }, [context]);
  useEffect(() => { if (!selected) select(wallet.name); }, [selected, select]);
  return <>
    <output>{connected ? address : 'Disconnected'}</output>
    <button disabled={!selected || connected} onClick={() => connect(...scope).catch(error => { window.connectFailure = error.name; })}>Connect wallet</button>
  </>;
}
createRoot(document.querySelector('main')).render(
  <WalletProvider wallets={[wallet]} autoConnect network={scope[1]} privateDataPermission={scope[0]} allowedPrivateData={scope[2]}>
    <Checkout />
  </WalletProvider>
);
