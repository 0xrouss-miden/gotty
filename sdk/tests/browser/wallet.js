import { connectMiden, fromTypedDataSigner } from '@gotty/miden';

let session;
let review;
let allowSave = false;
const saveAttempts = [];
window.fixture = {
  async prepare(address, accountId, recipient) {
    const wallet = fromTypedDataSigner({ address, signTypedData: data => window.signForTest(data) });
    session = await connectMiden({
      wallet, accountId, signal: new AbortController().signal,
      async onOperationUpdate(handle) {
        if (!allowSave) throw new Error('Journal is unavailable');
        sessionStorage.setItem('test-operation', JSON.stringify(handle));
      },
    });
    if (!session.recovered) throw new Error('The fixture requires an existing testnet account.');
    review = await session.prepareSend({ to: recipient, amount: 1n });
    return review.id;
  },
  enableJournal: () => { allowSave = true; },
  approve: () => session.authorize(review.id),
  async preparePrivate(to, consent) {
    review = await session.prepareSend({
      to, amount: 1n, visibility: 'private', confirmDisclosure: () => consent,
      async saveNoteFile(file) {
        const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', file.bytes)));
        saveAttempts.push({ proposalId: file.proposalId, noteId: file.noteId, size: file.bytes.length, digest });
        file.bytes.fill(0);
        throw new Error('Fixture storage unavailable');
      },
    });
    return { proposalId: review.id, noteId: review.noteId };
  },
  saveAttempts: () => saveAttempts,
  cancel: () => session.cancelReview(review.id),
  refresh: () => session.refresh().then(snapshot => snapshot.pending),
  close: () => session?.close(),
};
