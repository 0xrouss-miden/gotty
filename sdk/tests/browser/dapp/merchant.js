import { Transaction } from '@miden-sdk/miden-wallet-adapter-base';
import { connectPaymentHost } from '@gotty/miden/dapp';
import { recipient, issuer } from './accounts.js';
import { encodedOffer, offerId } from './swap-offer.js';
import { payoutId, payoutFile, expectedPayoutFile } from './payout.js';

const hostOrigin = new URL(location.href).searchParams.get('host');
const lifetime = new AbortController();
let connection;
window.merchant = {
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
    const transaction = Transaction.createConsumeTransaction(options.issuer ?? issuer.id, noteId, 'private', options.amount ?? 211,
      Uint8Array.from(atob(file), c => c.charCodeAt(0)));
    return connection.requestPrivateClaim(id, transaction);
  },
  pay(id, amount = 1000, encoding = 'address') {
    const transaction = Transaction.createSendTransaction(connection.address, recipient[encoding], issuer[encoding], 'public', amount);
    return connection.requestPayment(id, transaction);
  },
  status(id) { return connection.getPaymentStatus(id); },
  cancel() { lifetime.abort(); connection?.close(); },
  barrier(id) { window.parent.postMessage({ fixtureBarrier: id }, hostOrigin); },
};
