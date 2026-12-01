import { connectMiden, fromTypedDataSigner } from '@gotty/miden';

let session;
let review;
window.fixture = {
  async prepare(address, accountId, recipient) {
    const wallet = fromTypedDataSigner({ address, signTypedData: data => window.signForTest(data) });
    session = await connectMiden({ wallet, accountId, signal: new AbortController().signal });
    if (!session.recovered) throw new Error('The fixture requires an existing testnet account.');
    review = await session.prepareSend({ to: recipient, amount: 1n });
    return review.id;
  },
  approve: () => session.authorize(review.id),
  cancel: () => session.cancelReview(review.id),
  refresh: () => session.refresh().then(snapshot => snapshot.pending),
  close: () => session?.close(),
};
