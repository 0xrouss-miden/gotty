import { createRoot } from 'react-dom/client';
import React, { useEffect } from 'react';
import { PrivateDataPermission, AllowedPrivateData, WalletAdapterNetwork } from '@miden-sdk/miden-wallet-adapter-base';
import { WalletProvider, useWallet } from '@miden-sdk/miden-wallet-adapter-react';
import { GottyWalletAdapter } from '@gotty/miden/wallet-adapter';

const scope = [PrivateDataPermission.UponRequest, WalletAdapterNetwork.Testnet, AllowedPrivateData.None];
const query = new URL(location.href).searchParams;
const wallet = new GottyWalletAdapter({
  hostOrigin: query.get('host'),
  publicPaymentOutput: query.has('outputs') ? { findInvoice: () => undefined } : undefined,
  getRequestId() {
    if (query.has('outputs')) return 'checkout-output';
    throw Error('Restoring an address must never request payment.');
  },
});
function Checkout() {
  const context = useWallet();
  const { address, connected, wallet: selected, select, connect } = context;
  useEffect(() => { window.checkoutWallet = context; }, [context]);
  useEffect(() => { if (!selected) select(wallet.name); }, [selected, select]);
  return <>
    <output>{connected ? address : 'Disconnected'}</output>
    <button disabled={!selected || connected} onClick={() => connect(...scope)}>Connect wallet</button>
  </>;
}
createRoot(document.querySelector('main')).render(
  <WalletProvider wallets={[wallet]} autoConnect network={scope[1]} privateDataPermission={scope[0]} allowedPrivateData={scope[2]}>
    <Checkout />
  </WalletProvider>
);
