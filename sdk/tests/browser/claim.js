import { midenTestnet, connectEvmSigner, connectMiden, fromTypedDataSigner } from '@gotty/miden';
import { waitForInclusion } from '@gotty/miden/operations';
import { AccountId, Address, AuthSecretKey, FaucetType, FetchedNote, MidenClient, NoteFile, RpcClient } from '@miden-sdk/miden-sdk';
import { GuardianHttpClient, SESSION_REQUEST_VERSION } from '@openzeppelin/guardian-client';
import {
  buildConsumeNotesTransactionRequestFromNotes, createMultisigAccount, EcdsaSigner, MultisigClient,
} from '@openzeppelin/miden-multisig-client';
import { previewWithBaseFee } from './base-fee.ts';

// This page gets its own realm. Simulate the Guardian and RPC endpoints, keeping the account,
// EVM signature, co-signature, execution, proof worker and resulting balance real on MockChain.
// Each page builds its own chain. Leave the session open to end the page the way a reload does.
// With a base fee, return the error of the review instead. The account has no native asset to pay it.
window.claimOnDevice = async (address, { leaveOpen = false, baseFee, delayClose = false, afterClaim } = {}) => {
  const signal = new AbortController().signal;
  const checkpoints = [];
  let switching = false;
  const wallet = fromTypedDataSigner({ address, signTypedData(data) {
    if (data.primaryType === 'MidenTransaction' && !switching && (checkpoints.length !== 1 || checkpoints[0].txId)) {
      throw new Error('The review checkpoint must exist before the EVM spend prompt.');
    }
    return window.signForTest(data);
  } });
  const binding = await connectEvmSigner({ wallet, signal });
  const owner = binding.signer.commitment;
  binding.close();

  const issuer = await MidenClient.createMock({ storeName: `issuer-${crypto.randomUUID()}` });
  let session;
  try {
    (await issuer.syncChain()).free();
    const guardian = new EcdsaSigner(AuthSecretKey.ecdsaWithRNG());
    const { account } = await createMultisigAccount(issuer, {
      threshold: 1, signerCommitments: [owner], guardianCommitment: guardian.commitment,
      signatureScheme: 'ecdsa', storageMode: 'private',
    });
    const accountId = account.id().toString();
    const faucet = await issuer.accounts.create({ type: FaucetType.FungibleFaucet, symbol: 'TEST', decimals: 6, maxSupply: 1_000_000n });
    const tokenId = faucet.id().toString();
    await issuer.transactions.mint({ account: faucet.id(), to: account.id(), amount: 10_000n, type: 'private' });
    if (afterClaim) await issuer.transactions.mint({ account: faucet.id(), to: account.id(), amount: 10_000n, type: 'private' });
    await issuer.proveBlock();
    (await issuer.syncChain()).free();
    const [record, unspent] = await issuer.notes.listAvailable({ account: account.id() });
    const noteId = record.id().toString();
    const bytes = NoteFile.fromInputNote(record.toInputNote()).serialize();
    const { request } = await buildConsumeNotesTransactionRequestFromNotes(issuer, [record.toNote()], { accountId, approvalExpirationDelta: 40 });
    const mintAnchor = await issuer.transactions.captureAnchor(request);
    const mintBlock = await issuer.getSyncHeight();
    let anchor = mintAnchor;
    const serializedMockChain = await issuer.serializeMockChain();
    let device, store;
    MidenClient.create = async ({ useWorker, storeName }) => {
      if (useWorker !== false) throw new Error('The Miden worker would drop the callback prover.');
      // createMock has no useWorker option. Mirror the SDK setting during construction only.
      const Worker = window.Worker;
      try {
        window.Worker = undefined;
        device = await MidenClient.createMock({ storeName, serializedMockChain });
      } finally { window.Worker = Worker; }
      store = storeName;
      (await device.syncChain()).free();
      await device.accounts.import({ file: await issuer.accounts.export(account.id()) });
      if (await device.notes.get(noteId)) throw new Error('The recipient must start without the note.');
      // MockChain has zero fees and no issuer for the protocol fee token.
      device.feeFaucetId = async () => AccountId.fromHex(tokenId);
      device.protocolConfig = async () => ({ feeFaucetId: () => AccountId.fromHex(tokenId) });
      device.checkHealth = async () => ({ reachable: true, genesisCommitment: midenTestnet.genesisCommitment });
      device.chain.getBlockHeader = async () => ({ blockNum: () => 0, commitment: () => ({ toHex: () => midenTestnet.genesisCommitment }) });
      if (baseFee) device.transactions.preview = previewWithBaseFee(device, baseFee);
      return device;
    };

    const commitment = account.to_commitment().toHex(), now = new Date().toISOString();
    const state = { accountId, commitment, stateJson: { data: account.serialize().toBase64() }, createdAt: now, updatedAt: now };
    let id, delta;
    const api = GuardianHttpClient.prototype;
    api.getPubkey = async () => ({ commitment: guardian.commitment, pubkey: guardian.publicKey });
    api.getStatus = async () => ({ status: 'ok', environment: 'testnet', version: '0.20.0', sessions: { requestAuthVersion: SESSION_REQUEST_VERSION } });
    api.lookupAccountByKeyCommitment = async () => ({ accounts: [{ accountId }] });
    api.getState = async () => state;
    api.getStateTail = async () => ({ state, queue: [], acceptsSubmissions: true });
    api.getCanonicalNonce = async () => ({ accountId, nonce: 0, commitment });
    api.getDeltaProposals = async () => [];
    api.getDeltaHistory = async () => ({ entries: [] });
    api.pushDeltaProposal = async ({ nonce, deltaPayload }) => {
      delta = { accountId, nonce, deltaPayload, prevCommitment: commitment,
        status: { status: 'pending', timestamp: now, proposerId: owner, cosignerSigs: deltaPayload.signatures } };
      return { commitment: id, delta };
    };
    api.getDeltaProposal = async () => delta;
    api.pushDelta = async ({ nonce }) => ({ accountId, nonce, ackScheme: 'ecdsa',
      ackPubkey: guardian.publicKey, ackSig: await guardian.signCommitment(id) });
    MultisigClient.prototype.startSession = async () => ({ storeId: `${guardian.commitment}:${owner}`.toLowerCase() });
    MultisigClient.prototype.endSession = async () => true;
    const rpc = RpcClient.prototype;
    rpc.getBlockHeaderByNumber = async block => (block === mintBlock ? mintAnchor : anchor).blockHeader();
    rpc.getAccountProof = async id => ({ accountId: () => AccountId.fromHex(id.toString()), blockNum: () => 1,
      accountCommitment: () => ({ toHex: () => '0x' + '0'.repeat(64) }) });
    rpc.syncNotes = async () => ({ notes: () => [] });
    rpc.getNotesById = async () => [new FetchedNote(record.id(), record.metadata(), record.inclusionProof())];

    session = await connectMiden({
      wallet, signal, proving: 'local', onOperationUpdate: handle => { checkpoints.push(handle); },
      network: { rpcUrl: 'https://rpc.invalid', proverUrl: 'https://prover.invalid', guardianUrl: 'https://guardian.invalid', guardianCommitment: guardian.commitment, tokenId },
    });
    if (Address.fromBech32(session.address).accountId().toString() !== accountId) throw new Error('Unexpected receiving address.');
    await session.importPrivateNote(bytes, noteId);
    await session.importPrivateNote(bytes, noteId);
    const { notes } = await session.refresh();
    if (leaveOpen) {
      window.openSession = session;
      session = undefined;
      return store;
    }
    const consent = {
      calls: 0,
      confirmDisclosure(info) {
        this.calls++;
        return info.prover.mode === 'local';
      },
    };
    const pending = session.prepareClaim(noteId, consent);
    consent.confirmDisclosure = () => false;
    if (baseFee) return await pending.then(() => undefined, ({ name, code, reason }) => ({ name, code, reason }));
    const review = await pending;
    if (consent.calls !== 1) throw new Error('Expected the original claim consent method once.');
    id = review.id;
    await session.authorize(id);
    await device.proveBlock();
    (await device.syncChain()).free();
    const [initial, saved] = checkpoints;
    const tx = (await device.transactions.list()).find(item => item.id().toHex() === saved.txId);
    // MockChain's local TransactionRecord.blockNum() is the execution anchor. The RPC returns
    // RpcTransactionRecord.blockNum(), which reports inclusion like the committed status below.
    const block = tx.transactionStatus().getBlockNum();
    if (block !== await device.getSyncHeight()) throw new Error('The new block must include this claim.');
    anchor = await device.transactions.captureAnchor(request);
    api.getDelta = async () => ({ ...delta, newCommitment: tx.finalAccountState().toHex(), status: { status: 'canonical', timestamp: now } });
    rpc.syncTransactions = async (from, to, accounts) => from <= block && block <= to && accounts.some(id => id.toString() === accountId)
      ? [{ id: () => tx.id(), accountId: () => tx.accountId(), blockNum: () => block }] : [];
    const result = await waitForInclusion(session, saved, { intervalMs: 50, timeoutMs: 2_000 });
    const balance = await device.accounts.getBalance(accountId, tokenId);
    if (afterClaim) {
      if (result.status !== 'included') throw new Error('The deployment transaction must be included.');
      rpc.getNotesById = async () => [new FetchedNote(unspent.id(), unspent.metadata(), unspent.inclusionProof())];
      const unspentId = unspent.id().toString();
      await session.importPrivateNote(NoteFile.fromInputNote(unspent.toInputNote()).serialize(), unspentId);
      switching = true;
      return await afterClaim({ device, session, store, guardian, wallet, owner, tokenId, unspentId, signal });
    }
    if (delayClose) {
      // Chromium can signal a blocked delete while the last worker connection drains.
      const extra = await new Promise((resolve, reject) => {
        const request = indexedDB.open(store);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      extra.onversionchange = () => setTimeout(() => extra.close(), 100);
    }
    await session.close();
    return {
      recovered: session.recovered, notes: notes.length, amount: review.amount, balance, checkpoints: checkpoints.length,
      beforeSignature: initial.proposalId === id && !initial.txId, receipt: result.receipt, expected: { proposalId: id, txId: saved.txId, block },
      removed: !(await indexedDB.databases()).some(db => db.name === store),
    };
  } finally {
    await session?.close();
    await issuer[Symbol.asyncDispose]();
  }
};
