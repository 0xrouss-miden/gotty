import { Transaction } from '@miden-sdk/miden-wallet-adapter-base';
import { connectPaymentHost } from '@gotty/miden/dapp';
import { recipient, issuer } from './accounts.js';

const hostOrigin = new URL(location.href).searchParams.get('host');
const lifetime = new AbortController();
let connection;
window.merchant = {
  async connect() {
    connection = await connectPaymentHost({ hostOrigin, signal: lifetime.signal });
    return connection.address;
  },
  pay(id, amount = 1000, encoding = 'address') {
    const transaction = Transaction.createSendTransaction(connection.address, recipient[encoding], issuer[encoding], 'public', amount);
    return connection.requestPayment(id, transaction);
  },
  status(id) { return connection.getPaymentStatus(id); },
  cancel() { lifetime.abort(); connection?.close(); },
  barrier(id) { window.parent.postMessage({ fixtureBarrier: id }, hostOrigin); },
};
