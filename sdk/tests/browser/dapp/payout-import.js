import { connectMiden, fromTypedDataSigner, midenTestnet } from '@gotty/miden';
import { connectGuardianSigner } from '@gotty/miden/signer';
import { AccountId, ChainAnchor, MidenClient, RpcClient } from '@miden-sdk/miden-sdk';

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
    ledger.checkHealth = async () => ({ reachable: true, genesisCommitment: midenTestnet.genesisCommitment });
    ledger.chain.getBlockHeader = async () => ({ blockNum: () => 0, commitment: () => ({ toHex: () => midenTestnet.genesisCommitment }) });
    ledger.protocolConfig = async () => {
      const fee = await ledger.feeFaucetId();
      return { feeFaucetId: () => fee };
    };
    const create = MidenClient.create;
    // The local chain has no account proof endpoint. This account has never transacted.
    const proof = RpcClient.prototype.getAccountProof;
    RpcClient.prototype.getAccountProof = async id => ({ accountId: () => AccountId.fromHex(id.toString()),
      blockNum: () => 1, accountCommitment: () => ({ toHex: () => '0x' + '0'.repeat(64) }) });
    MidenClient.create = async () => ledger;
    try {
      session = await connectMiden({ wallet: fromTypedDataSigner({ address, signTypedData: window.signForFixture }),
        network: { rpcUrl: location.origin, guardianUrl: location.origin + '/guardian', guardianCommitment: fixture.guardian,
          proverUrl: location.origin, noteTransportUrl: location.origin, tokenId: fixture.feeFaucet },
        signal: new AbortController().signal });
      return session.id;
    } finally { MidenClient.create = create; RpcClient.prototype.getAccountProof = proof; }
  },
  async import(fixture) {
    // Keep GetNotesById on gRPC. The issuer's serialized anchor supplies the exact mined header.
    const read = RpcClient.prototype.getBlockHeaderByNumber;
    RpcClient.prototype.getBlockHeaderByNumber = async block => {
      if (!fixture.anchor) throw new Error('An absent payout has no block to read.');
      const anchor = ChainAnchor.deserialize(bytes(fixture.anchor));
      try {
        if (block !== anchor.blockNum()) throw new Error('Expected the payout’s inclusion block.');
        return anchor.blockHeader();
      } finally { anchor.free(); }
    };
    try { return await session.importPrivateNote(bytes(fixture.file), fixture.noteId, { faucetId: fixture.faucet }); }
    finally { RpcClient.prototype.getBlockHeaderByNumber = read; }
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
