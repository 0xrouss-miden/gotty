import { connectMiden, fromTypedDataSigner } from '@gotty/miden';
import { connectGuardianSigner } from '@gotty/miden/signer';
import { MidenClient } from '@miden-sdk/miden-sdk';

let session, ledger;
const bytes = base64 => Uint8Array.fromBase64(base64);
window.importPayout = {
  async signer(address) {
    const signer = await connectGuardianSigner(address, window.signForFixture, () => {});
    return signer.commitment;
  },
  async open(address, fixture) {
    // Replace only the Miden node backing the account store. The session still creates its
    // own RpcClient, and notes.import still writes through the WASM client to IndexedDB.
    ledger = await MidenClient.createMock({ serializedMockChain: bytes(fixture.chain) });
    const create = MidenClient.create;
    MidenClient.create = async () => ledger;
    try {
      session = await connectMiden({ wallet: fromTypedDataSigner({ address, signTypedData: window.signForFixture }),
        network: { rpcUrl: location.origin, guardianUrl: location.origin + '/guardian',
          proverUrl: location.origin, noteTransportUrl: location.origin, tokenId: fixture.feeFaucet },
        signal: new AbortController().signal });
      return session.id;
    } finally { MidenClient.create = create; }
  },
  import(fixture) {
    return session.importPrivateNote(bytes(fixture.file), fixture.noteId, { faucetId: fixture.faucet });
  },
  async claim(fixture) {
    try {
      await session.preparePrivateClaim({ noteBytes: bytes(fixture.file), noteId: fixture.noteId,
        amount: BigInt(fixture.amount), faucetId: fixture.faucet, confirmDisclosure: () => true });
    } catch (error) { return { code: error.code, reason: error.reason, noteId: error.noteId, message: error.message }; }
    throw new Error('An absent payout reached financial review.');
  },
  async available() {
    return (await ledger.notes.listAvailable({ account: session.id })).map(note => note.id().toString());
  },
  close: () => session.close(),
};
