import { AllowedPrivateData, PrivateDataPermission, Transaction, WalletAdapterNetwork } from '@miden-sdk/miden-wallet-adapter-base';
import { connectPaymentHost } from '@gotty/miden/dapp';
import { recipient, issuer } from './accounts.js';
import { encodedOffer, offerId } from './swap-offer.js';
import { payoutId, payoutFile, expectedPayoutFile } from './payout.js';

const hostOrigin = new URL(location.href).searchParams.get('host');
const lifetime = new AbortController();
let connection;
window.merchant = {
  async assetAdapter(network) {
    const { GottyWalletAdapter } = await import('@gotty/miden/wallet-adapter');
    const adapter = new GottyWalletAdapter({ network, hostOrigin, fungibleAssets: true });
    const selection = network === 'mainnet' ? WalletAdapterNetwork.Mainnet : WalletAdapterNetwork.Testnet;
    await adapter.connect(PrivateDataPermission.UponRequest, selection, AllowedPrivateData.Assets);
    window.assetAdapter = adapter;
    return adapter.address;
  },
  async connect(features = false) {
    connection = await connectPaymentHost({ hostOrigin, signal: lifetime.signal,
      ...(features && { requiredFeatures: Array.isArray(features) ? features : ['privateSwapFill'] }) });
    return connection.address;
  },
  fill(id, amount = 211) {
    const bytes = Uint8Array.from(atob(encodedOffer), c => c.charCodeAt(0));
    const transaction = Transaction.createConsumeTransaction(issuer.id, offerId, 'private', amount, bytes);
    return connection.requestSwapFill(id, transaction);
  },
  claim(id, options = {}) {
    const file = options.file === 'offer' ? encodedOffer : options.file === 'expected' ? expectedPayoutFile : payoutFile;
    const noteId = options.file === 'offer' ? offerId : payoutId;
    const bytes = options.file === 'malformed' ? Uint8Array.of(1, 7) : Uint8Array.from(atob(file), c => c.charCodeAt(0));
    const transaction = Transaction.createConsumeTransaction(options.issuer ?? issuer.id, noteId, 'private', options.amount ?? 211, bytes);
    return connection.requestPrivateClaim(id, transaction);
  },
  pay(id, amount = 1000, encoding = 'address') {
    const to = encoding === 'routed' ? recipient.address + '_qr7qqq9wr6w' : recipient[encoding];
    const transaction = Transaction.createSendTransaction(connection.address, to, issuer[encoding] ?? issuer.id, 'public', amount);
    return connection.requestPayment(id, transaction);
  },
  privatePay(id, to = recipient.address) {
    return connection.requestPrivatePayment(id, Transaction.createSendTransaction(connection.address, to, issuer.id, 'private', 211));
  },
  receive(id, failSave = false) {
    return connection.receivePrivatePayment(id, async ({ noteId, bytes }) => {
      if (failSave) throw Error('Merchant storage is unavailable');
      localStorage.setItem('test-delivery:' + id, JSON.stringify({ noteId, bytes: Array.from(bytes) }));
    });
  },
  status(id) { return connection.getPaymentStatus(id); },
  cancel() { lifetime.abort(); connection?.close(); },
  barrier(id) { window.parent.postMessage({ fixtureBarrier: id }, hostOrigin); },
};
