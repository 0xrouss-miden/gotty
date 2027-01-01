import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bytesToHex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { AccountId, MidenClient, RpcClient, TransactionProver } from '@miden-sdk/miden-sdk';
import { EcdsaSigner } from '@openzeppelin/miden-multisig-client';
import { GuardianHttpError, SESSION_REQUEST_VERSION, type ExecutionDelta } from '@openzeppelin/guardian-client';
import { connectMiden, fromTypedDataSigner, midenMainnet, midenTestnet, ReviewPreflightError, type OperationHandle } from '@gotty/miden';
import { waitForInclusion } from '@gotty/miden/operations';
import { accountId, networkAddress } from '../src/miden/address.ts';
import { createGuardianFixture } from './helpers/guardian-fixture.ts';
import { mockDeployment } from './helpers/network.ts';

test('Mainnet review, private disclosure, witness and payment are bound to the same deployment through failures', async t => {
  const f = await createGuardianFixture(t);
  const { network: endpoints, guardianApi, accountId: id, pay, maker } = f;
  const scope = { network: 'mainnet', genesisCommitment: midenMainnet.genesisCommitment } as const;
  const fee = accountId(midenMainnet.tokenId, 'mainnet');
  const network = { ...midenMainnet, ...endpoints, tokenId: midenMainnet.tokenId };
  const checkpoints: OperationHandle[] = [];
  const signer = privateKeyToAccount(bytesToHex(f.owner.serialize().subarray(1)));
  const device = await f.openDevice(f.chain, f.accountFile);
  const probe = await MidenClient.createMock();
  let requests = 0, spending = 0, proving = 0, submissions = 0;
  let rpcDown = false, guardianDown = false, switchedRpc = false, proverDown = false, interruptBeforeBroadcast = false;
  const wallet = fromTypedDataSigner({ address: signer.address, async signTypedData(data) {
    if (data.primaryType === 'MidenTransaction') spending++;
    return signer.signTypedData(data);
  } });
  for (const client of [probe, device]) {
    mockDeployment(t, client, scope.genesisCommitment);
    t.mock.method(client, 'feeFaucetId', async () => AccountId.fromHex(fee));
    t.mock.method(client, 'checkHealth', async () => ({
      reachable: !rpcDown, genesisCommitment: switchedRpc ? midenTestnet.genesisCommitment : scope.genesisCommitment,
    }));
  }
  t.mock.method(globalThis, 'fetch', () => assert.fail('No external network in the Mainnet fixture'));
  t.mock.method(MidenClient, 'create', async () => requests++ === 0 ? probe : device);
  t.mock.method(guardianApi, 'getStatus', async () => {
    if (guardianDown) throw new Error('Guardian offline');
    return { status: 'ok', environment: 'cedar', version: '0.20.0', sessions: { requestAuthVersion: SESSION_REQUEST_VERSION } };
  });
  const guardian = new EcdsaSigner(f.guardian);
  t.mock.method(guardianApi, 'getDeltaHistory', async () => ({ entries: [] }));
  t.mock.method(guardianApi, 'getDelta', async () => ({ ...f.drafts.get(checkpoints.at(-1)!.proposalId),
    status: { status: 'candidate', timestamp: f.now } }));
  t.mock.method(guardianApi, 'pushDelta', async (delta: ExecutionDelta) => ({
    accountId: id, nonce: delta.nonce, ackScheme: 'ecdsa', ackPubkey: guardian.publicKey,
    ackSig: await guardian.signCommitment(checkpoints.at(-1)!.proposalId),
  }));
  const proofs = t.mock.method(RpcClient.prototype, 'getAccountProof', async () => ({
    blockNum: () => 1, accountId: () => f.account.id(), accountCommitment: () => f.account.to_commitment(),
  }));
  const execute = device.transactions.executeRequest.bind(device.transactions);
  t.mock.method(device.transactions, 'executeRequest', async (...args: Parameters<typeof execute>) => {
    const executed = await execute(...args);
    const prove = executed.prove.bind(executed);
    t.mock.method(executed, 'prove', async (options?: Parameters<typeof prove>[0]) => {
      assert.equal(options?.prover?.endpoint(), network.proverUrl);
      proving++;
      if (proverDown) throw new Error('Prover offline');
      const proved = await prove({ prover: TransactionProver.newLocalProver() });
      const submit = proved.submit.bind(proved);
      t.mock.method(proved, 'submit', () => {
        submissions++;
        assert.equal(checkpoints.at(-1)?.txId, proved.proof.id().toHex());
        return submit();
      });
      return proved;
    });
    return executed;
  });
  const session = await connectMiden({ network, wallet, signal: new AbortController().signal,
    onOperationUpdate(item) {
      checkpoints.push(item);
      if (interruptBeforeBroadcast && item.txId) guardianDown = true;
    } });
  t.after(() => session.close());
  assert.equal(session.id, id);
  const snapshot = await session.refresh();
  assert.equal(snapshot.network, scope.network);
  assert.equal(snapshot.genesisCommitment, scope.genesisCommitment);
  const balances = await session.getFungibleBalances();
  assert.ok(balances.length && balances.every(asset => asset.faucetId.startsWith('mm1')));
  const recipient = maker.id().toString();
  const to = networkAddress(recipient, 'mainnet');
  const terms = { to, amount: 5n, faucetId: pay.faucetId, reusePendingProposal: false };
  await assert.rejects(session.prepareSend({ ...terms, to: networkAddress(recipient, 'testnet') }), /Mainnet address/);
  const consent = t.mock.fn(() => false);
  await assert.rejects(session.prepareSend({ ...terms, faucetId: accountId(midenTestnet.tokenId), visibility: 'private',
    confirmDisclosure: consent }), /another Miden network/);
  assert.equal(consent.mock.callCount(), 0);
  let disclosed = false;
  await assert.rejects(session.prepareSend({ ...terms, visibility: 'private', confirmDisclosure(details) {
    assert.equal(details.network, scope.network);
    assert.equal(details.genesisCommitment, scope.genesisCommitment);
    assert.equal(details.faucetId, pay.faucetId);
    disclosed = true;
    return false;
  } }), /Permission is required/);
  assert.ok(disclosed);
  await assert.rejects(session.prepareSend({ ...terms, visibility: 'private', confirmDisclosure() {
    switchedRpc = true;
    return true;
  } }), /different Miden genesis/);
  switchedRpc = false;
  const review = await session.prepareSend(terms);
  assert.ok(review.kind === 'send');
  assert.equal(review.recipient, to);
  assert.equal(review.feeFaucetId, fee);
  assert.equal(review.operation.version, 2);
  assert.equal(review.operation.genesisCommitment, scope.genesisCommitment);
  await assert.rejects(f.session.getOperationStatus(review.operation), /different account, network or Guardian/);
  const before = f.post.mock.callCount();
  const stopped = (cause: string) => (error: unknown) => {
    assert.ok(error instanceof ReviewPreflightError && error.cause instanceof Error);
    assert.equal(error.code, 'review_service_unavailable');
    assert.equal(error.unsignedProposalId, review.id);
    assert.equal(Reflect.get(error.cause, 'code'), cause);
    return true;
  };
  const sync = t.mock.method(device, 'syncChain');
  const accountRead = t.mock.method(guardianApi, 'getCanonicalNonce');
  guardianDown = true;
  await assert.rejects(session.authorize(review.id), stopped('guardian_unavailable'));
  guardianDown = false;
  rpcDown = true;
  await assert.rejects(session.authorize(review.id), stopped('rpc_unavailable'));
  rpcDown = false;
  assert.equal(sync.mock.callCount(), 0);
  assert.equal(accountRead.mock.callCount(), 0);
  sync.mock.mockImplementationOnce(async () => { throw new Error('RPC connection lost during sync'); });
  await assert.rejects(session.authorize(review.id), stopped('rpc_unavailable'));
  const interrupted = new GuardianHttpError(503, 'Unavailable', JSON.stringify({
    code: 'network_error', message: 'Guardian connection lost during account read', meta: { retryable: true },
  }));
  accountRead.mock.mockImplementationOnce(async () => { throw interrupted; });
  await assert.rejects(session.authorize(review.id), stopped('network_error'));
  assert.equal(spending, 0);
  assert.equal(f.post.mock.callCount(), before);
  switchedRpc = true;
  await assert.rejects(session.authorize(review.id), /different Miden genesis/);
  const priorProofs = proofs.mock.callCount();
  const notes = t.mock.method(RpcClient.prototype, 'getNotesById', () => assert.fail('No private note lookup on another RPC.'));
  await assert.rejects(session.getFungibleBalances(), /different Miden genesis/);
  await assert.rejects(session.importPrivateNote(new Uint8Array([0]), review.id), /different Miden genesis/);
  assert.equal(proofs.mock.callCount(), priorProofs);
  assert.equal(notes.mock.callCount(), 0);
  notes.mock.restore();
  await assert.rejects(session.refresh(), /different Miden genesis/);
  await assert.rejects(session.getOperationStatus(review.operation), /different Miden genesis/);
  assert.equal(spending, 0);
  switchedRpc = false;
  proverDown = true;
  await assert.rejects(session.authorize(review.id), /Prover offline/);
  assert.equal(spending, 1);
  assert.equal(proving, 1);
  assert.equal(submissions, 0);
  proverDown = false;
  switchedRpc = true;
  await assert.rejects(session.retryProof());
  assert.equal(proving, 1);
  switchedRpc = false;
  interruptBeforeBroadcast = true;
  await assert.rejects(session.retryProof(), /Guardian/);
  const saved = checkpoints.at(-1);
  assert.ok(saved?.txId);
  assert.equal(spending, 1);
  assert.equal(proving, 2);
  assert.equal(submissions, 0);
  interruptBeforeBroadcast = false;
  guardianDown = false;
  await session.retryProof();
  assert.equal(checkpoints.at(-1)?.txId, saved.txId);
  assert.equal(spending, 1);
  assert.equal(proving, 3);
  assert.equal(submissions, 1);
  // A failed service probe keeps polling the very same checkpoint, without contacting the account.
  guardianDown = true;
  switchedRpc = true;
  await assert.rejects(session.getOperationStatus(saved), /different Miden genesis/);
  switchedRpc = false;
  let polls = 0;
  const receipt = { ...scope, proposalId: saved.proposalId, txId: saved.txId, block: saved.scanFrom + 1 };
  const confirmation = await waitForInclusion({ id, ...scope, signal: session.signal, async getOperationStatus(operation) {
    assert.equal(operation.txId, saved.txId);
    polls++;
    if (polls === 3) return { status: 'confirmed', receipt };
    guardianDown = polls === 1;
    rpcDown = polls === 2;
    const state = await session.getOperationStatus(operation);
    assert.deepEqual(state, { status: 'unknown' });
    return state;
  } }, saved, { intervalMs: 1, timeoutMs: 5000 });
  assert.deepEqual(confirmation, { status: 'included', receipt });
  assert.equal(polls, 3);
  assert.equal(submissions, 1);
  assert.equal(spending, 1);
  assert.equal(checkpoints.at(-1)?.proposalId, review.id);
  assert.ok(checkpoints.at(-1)?.txId);
  assert.ok(checkpoints.every(item => item.network === 'mainnet' && item.genesisCommitment === scope.genesisCommitment));
});
