import { connectMiden, fromEip1193, fromTypedDataSigner } from '@gotty/miden';
import { parseOperationHandle, waitForInclusion } from '@gotty/miden/operations';
import { Address, MidenClient, NetworkId } from '@miden-sdk/miden-sdk';

let session, client;
const share = { confirmDisclosure: () => true };

async function sign(data) {
  const signature = await window.signForTest(data);
  if (!signature) throw Object.assign(new Error('Declined by the test wallet'), { code: 4001 });
  return signature;
}

function walletFor(address, provider) {
  if (!provider) return fromTypedDataSigner({ address, signTypedData: sign });
  return fromEip1193({ address, provider: {
    async request({ method, params }) {
      if (method === 'eth_accounts') return [address];
      if (method === 'eth_signTypedData_v4' && params[0] === address) return sign(JSON.parse(params[1]));
      throw new Error('Unexpected wallet request');
    },
  } });
}

window.gotty = {
  async connect({ address, provider, login }) {
    session = await connectMiden({
      wallet: walletFor(address, provider), signal: new AbortController().signal,
      reconnect: { profile: 'payments-check', session: login }, onOperationUpdate: handle => window.saveForTest(handle),
    });
    return { id: session.id, address: session.address, tokenId: session.tokenId, recovered: session.recovered };
  },
  async read() {
    const { balance, notes, pending, account, guardian } = await session.refresh();
    return { balance, notes, nonce: account.nonce, settled: !pending && account.commitment === guardian.commitment };
  },
  async prepare({ claim, ...payment }) {
    const { id, fee, noteId } = await (claim ? session.prepareClaim(claim, share) : session.prepareSend({ ...payment, ...share }));
    return { id, fee, noteId };
  },
  // Deliver an earlier private payment. A device that saved nothing finds it in the account's history.
  async deliver(noteId) {
    const { history } = await session.refresh();
    const entry = history.find(({ outputNotes }) => outputNotes.some(note => note.noteId === noteId));
    return entry && session.deliverPrivateNote({ nonce: entry.nonce, noteId });
  },
  // Find the last private payment in the account's history, as a device that saved nothing would.
  async noteFile() {
    const { entries } = await session.getHistory();
    const { nonce, outputNotes: [{ noteId }] } = entries.find(entry => entry.outputNotes.some(note => note.noteType === 'private'));
    return session.getPrivateNoteFile({ nonce, noteId });
  },
  receive: ({ noteId, bytes }) => session.importPrivateNote(bytes, noteId).then(({ status }) => status),
  authorize: id => session.authorize(id).then(() => 'submitted', ({ code, message }) => code ?? message),
  cancel: id => session.cancelReview(id),
  confirm: handle => waitForInclusion(session, parseOperationHandle(handle, session.id)),
  output: payment => session.getPublicPaymentOutput(payment).then(output => output?.noteId),
  close: () => session.close(),
};

// A recipient without Gotty. It only uses the Miden client and the services that client selects for testnet.
window.native = {
  async create() {
    client = await MidenClient.createTestnet({ proverUrl: 'testnet' });
    const id = (await client.accounts.create()).id();
    return { id: id.toString(), address: Address.fromAccountId(id).toBech32(NetworkId.testnet()) };
  },
  async sync() {
    await client.sync();
    return client.getSyncHeight();
  },
  async claim(account, noteId) {
    await client.notes.waitFor({ account, timeout: 60_000 });
    const { txId } = await client.transactions.consume({ account, notes: [noteId] });
    await client.transactions.waitFor(txId, { timeout: 100_000, interval: 2_500 });
    await client.syncChain();
    return { txId: txId.toHex(), balance: await client.accounts.getBalance(account, await client.feeFaucetId()) };
  },
};
