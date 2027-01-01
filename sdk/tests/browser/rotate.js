import './claim.js';
import { connectMiden, getPrivateNoteInbox, inspectGuardianSwitch, midenTestnet } from '@gotty/miden';
import { AccountId, AuthSecretKey, MidenClient, RpcClient, Word } from '@miden-sdk/miden-sdk';
import { GuardianHttpClient } from '@openzeppelin/guardian-client';
import { EcdsaSigner, MultisigClient } from '@openzeppelin/miden-multisig-client';

// Continue the local proof fixture on the same chain, with one unspent private input and a deployed account.
window.rotateOnDevice = address => window.claimOnDevice(address, { afterClaim: rotate });

async function rotate({ device, session, store, guardian, wallet, owner, tokenId, unspentId, signal }) {
  const api = GuardianHttpClient.prototype;
  const rpc = RpcClient.prototype;
  const next = new EcdsaSigner(AuthSecretKey.ecdsaWithRNG());
  const target = { guardianUrl: 'https://replacement.invalid', guardianCommitment: next.commitment };
  const network = { rpcUrl: 'https://rpc.invalid', proverUrl: 'https://prover.invalid', ...target, tokenId };
  const accountId = session.id;
  const id = () => AccountId.fromHex(accountId);
  let current = await device.accounts.get(accountId), height = await device.getSyncHeight();
  const commitment = () => current.to_commitment();
  const state = () => ({ accountId, commitment: commitment().toHex(), stateJson: { data: current.serialize().toBase64() } });
  let registered = false, submitted, serializedMockChain;
  api.getPubkey = async function () {
    const key = this.endpoint === target.guardianUrl ? next : guardian;
    if (key === guardian && submitted) throw new Error('Previous Guardian offline.');
    return { commitment: key.commitment, pubkey: key.publicKey };
  };
  api.getCanonicalNonce = async () => ({ accountId, nonce: Number(current.nonce().asInt()), commitment: commitment().toHex() });
  api.getState = async () => state();
  api.getStateTail = async () => ({ state: state(), queue: [], acceptsSubmissions: true });
  api.getDeltaProposals = async () => [];
  api.getDeltaHistory = async () => ({ entries: [] });
  rpc.getAccountDetails = async () => ({ commitment });
  rpc.getAccountProof = async () => ({ blockNum: () => height, accountId: id, accountCommitment: commitment });
  rpc.syncTransactions = async () => submitted ? [{ blockNum: () => height, accountId: id, id: () => Word.fromHex(submitted) }] : [];
  const execute = device.transactions.executeRequest.bind(device.transactions);
  device.transactions.executeRequest = async (...args) => {
    const execution = await execute(...args);
    const prove = execution.prove.bind(execution);
    execution.prove = async options => {
      const proof = await prove(options);
      const submit = proof.submit.bind(proof);
      proof.submit = async () => {
        if (submitted) throw new Error('Duplicate submission.');
        const txId = proof.proof.id().toHex();
        await (await submit()).apply();
        await device.proveBlock();
        (await device.syncChain()).free();
        height = await device.getSyncHeight();
        current = await device.accounts.get(accountId);
        serializedMockChain = Uint8Array.from(await device.serializeMockChain());
        submitted = txId;
      };
      return proof;
    };
    return execution;
  };
  const saved = new Map();
  const result = await session.switchGuardian({
    target,
    confirmSwitch: review => review.prover.mode === 'local' && review.noteCount === 1 && review.nonce === 2,
    async saveCheckpoint({ phase, bytes }) {
      saved.set(phase, bytes.slice());
      return saved.get(phase).slice();
    },
  });
  const removed = !(await indexedDB.databases()).some(db => db.name === store);
  if (!removed || result.status !== 'submitted' || !submitted || submitted !== result.txId) throw new Error('Switch was not submitted.');
  const checkpoint = saved.get('before-submission');
  const stores = [];
  MidenClient.create = async ({ storeName }) => {
    stores.push(storeName);
    const Worker = window.Worker;
    let client;
    try {
      window.Worker = undefined;
      client = await MidenClient.createMock({ storeName, serializedMockChain });
    } finally { window.Worker = Worker; }
    client.checkHealth = async () => ({ reachable: true, genesisCommitment: midenTestnet.genesisCommitment });
    client.chain.getBlockHeader = async () => ({ blockNum: () => 0, commitment: () => ({ toHex: () => midenTestnet.genesisCommitment }) });
    client.feeFaucetId = async () => AccountId.fromHex(tokenId);
    client.protocolConfig = async () => ({ feeFaucetId: () => AccountId.fromHex(tokenId) });
    return client;
  };
  api.lookupAccountByKeyCommitment = async () => ({ accounts: registered ? [{ accountId }] : [] });
  api.configure = async function ({ initialState }) {
    if (registered || this.endpoint !== target.guardianUrl || initialState.data !== state().stateJson.data) {
      throw new Error('Unexpected account registration.');
    }
    registered = true;
    return { success: true };
  };
  MultisigClient.prototype.startSession = async () => ({ storeId: next.commitment + ':' + owner });
  MultisigClient.prototype.create = async () => { throw new Error('No replacement account.'); };
  const status = await inspectGuardianSwitch({ network, checkpoint, signal });
  if (status.status !== 'included' || status.txId !== submitted || status.block !== height) throw new Error('Unverified change.');
  const recovered = await connectMiden({ network, wallet, signal, proving: 'local',
    recoverGuardianSwitch: { checkpoint, confirmRegistration: consent => consent.txId === submitted && consent.noteCount === 1 },
  });
  let evidence;
  try {
    const [note, extra] = await getPrivateNoteInbox(recovered);
    const snapshot = await recovered.refresh();
    evidence = { sameAccount: recovered.id === accountId, recovered: recovered.recovered, registered, phases: [...saved.keys()],
      preserved: !extra && note?.noteId === unspentId, balance: snapshot.balance, nonce: snapshot.account.nonce };
  } finally {
    await recovered.close();
  }
  if ((await indexedDB.databases()).some(db => stores.includes(db.name))) throw new Error('Residual account store.');
  return evidence;
}
