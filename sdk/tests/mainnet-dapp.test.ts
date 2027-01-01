import assert from 'node:assert/strict';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { IDBFactory } from 'fake-indexeddb';
import { AllowedPrivateData, PrivateDataPermission, WalletAdapterNetwork } from '@miden-sdk/miden-wallet-adapter-base/dist/types.js';
import * as packaged from '@gotty/miden/dapp';
import * as packagedAdapter from '@gotty/miden/wallet-adapter';
import * as source from '../src/dapp.ts';
import * as sourceAdapter from '../src/wallet-adapter.ts';
import { MAINNET_PAYMENT_PROTOCOL as protocol, PAYMENT_PROTOCOL, paymentDisconnect, paymentReply,
  privateAckReply, privateFileReply, publicOutputReply } from '../src/dapp/protocol.ts';
import { accountId, networkAddress } from '../src/miden/address.ts';
import { midenMainnet, midenTestnet } from '../src/miden/network.ts';
import { entryContracts } from './helpers/entry-contracts.ts';
import { deferred, hostFrame, merchantFrame, wallet } from './helpers/payment-frame.ts';

const contract = entryContracts(source, packaged);
const adapterContract = entryContracts(sourceAdapter, packagedAdapter);
const scope = { network: 'mainnet', genesisCommitment: midenMainnet.genesisCommitment } as const;
const origin = 'https://merchant.example';
const id = '0x9aa0b2fbbbf70d416310f9553d4772';
const address = networkAddress(id, 'mainnet');
const recipient = networkAddress('0x1f54dec1b1066fc120cf25e9d6731a', 'mainnet');
const tokenId = accountId(midenMainnet.tokenId, 'mainnet');
const foreign = accountId(midenTestnet.tokenId);
const foreignIssuers = [foreign, networkAddress(foreign, 'mainnet')];
const payload = { senderAddress: address, recipientAddress: recipient, faucetId: midenMainnet.tokenId, amount: 10, noteType: 'public' } as const;
const included = { status: 'included', txId: '0x' + '66'.repeat(32), block: 40 } as const;
const permission = PrivateDataPermission.UponRequest;
const network = WalletAdapterNetwork.Mainnet;
const unexpected = async () => assert.fail('This grant cannot authorize a spend.');

contract('a host checks the session and explicit grant before exposing any Mainnet address or order', async (t, api) => {
  globalThis.indexedDB = new IDBFactory();
  const frame = hostFrame(t, origin, wallet);
  const signal = new AbortController().signal;
  const session = { ...scope, tokenId, id, address, signal, authorize: unexpected, getOperationStatus: unexpected,
    prepareSend: unexpected, cancelReview: unexpected };
  const journal = api.createPaymentJournal();
  const reviewRequest = t.mock.fn((request: source.RequestedPayment) => {
    assert.equal(request.network, 'mainnet');
    assert.equal(request.genesisCommitment, scope.genesisCommitment);
    assert.equal(request.faucetId, tokenId);
    return false;
  });
  const options = { frame: frame.element, expectedOrigin: origin, signal, session, journal, reviewRequest, confirmPayment: unexpected };
  assert.throws(() => api.attachPaymentFrame(options), { code: 'invalid_request' });
  assert.throws(() => api.attachPaymentFrame({ ...options, session: {
    ...session, network: undefined, genesisCommitment: undefined,
  } }), { code: 'invalid_request' });
  assert.throws(() => api.attachPaymentFrame({ ...options, network: 'mainnet',
    session: { ...session, genesisCommitment: midenTestnet.genesisCommitment } }), { code: 'invalid_request' });
  const onClose = t.mock.fn();
  api.attachPaymentFrame({ ...options, network: 'mainnet', onClose });
  const refused = await frame.ask({ version: 1, method: 'connect' });
  assert.equal(refused.type, 'error');
  assert.equal(JSON.stringify(refused).includes(address), false);
  const hello = await frame.ask({ protocol, version: 1, method: 'connect' });
  assert.ok(hello.type === 'result' && hello.method === 'connect');
  assert.deepEqual(hello.result, { ...scope, address });
  const transaction = { type: 'send', payload };
  const order = { method: 'requestPayment', version: 1, requestId: 'same-order', transaction };
  frame.send(frame.header(order));
  frame.send(frame.header({ method: 'disconnect', version: 1 }));
  await nextTurn();
  assert.equal(reviewRequest.mock.callCount(), 0);
  assert.equal(onClose.mock.callCount(), 0);
  const wrong = await frame.ask({ ...order, protocol,
    transaction: { type: 'send', payload: { ...payload, faucetId: midenTestnet.tokenId } } });
  assert.ok(wrong.type === 'error' && wrong.code === 'invalid_request');
  const reply = await frame.ask({ ...order, protocol });
  assert.ok(reply.type === 'result' && reply.method === 'requestPayment' && reply.result.status === 'denied');
  assert.equal(reviewRequest.mock.callCount(), 1);
  const key = { origin, accountId: id, requestId: order.requestId };
  assert.equal((await journal.get({ ...scope, ...key }))?.denied, true);
  assert.equal(await journal.get({ ...key, network: 'testnet' }), undefined);
  Object.assign(session, { network: 'testnet' });
  frame.send(frame.header({ ...order, protocol }));
  assert.equal(onClose.mock.callCount(), 1);
  assert.equal(frame.replies.at(-1)?.method, 'disconnect');
  assert.equal(frame.replies.at(-1)?.protocol, protocol);
});

contract('the client validates the deployment before sending a private request or accepting balances', async (t, api) => {
  const frame = merchantFrame(t);
  const signal = new AbortController().signal;
  const requiredFeatures = ['privateP2idClaim', 'privateP2idSend', 'publicPaymentOutput', 'fungibleAssets'] as const;
  const options = { hostOrigin: wallet, network: 'mainnet', requiredFeatures, signal, expectedRecipientId: recipient } as const;
  assert.equal(api.toMidenAccountId(address, 'mainnet'), id);
  assert.throws(() => api.toTestnetAccountId(address));
  await assert.rejects(api.connectPaymentHost({ ...options, expectedRecipientId: midenTestnet.tokenId }), { code: 'invalid_request' });
  for (const expectedRecipientId of foreignIssuers) {
    await assert.rejects(api.connectPaymentHost({ ...options, expectedRecipientId }), { code: 'invalid_request' });
  }
  assert.equal(frame.sent.length, 0);
  const refused = api.connectPaymentHost(options);
  const first = frame.sent[0];
  const grants = { address, ...scope, features: requiredFeatures, expectedRecipientId: api.toMidenAccountId(recipient, 'mainnet') };
  const response = paymentReply(first, grants);
  frame.receive({ ...response, result: { ...grants, genesisCommitment: midenTestnet.genesisCommitment } });
  await assert.rejects(refused, { code: 'invalid_request' });
  const connecting = api.connectPaymentHost(options);
  const hello = frame.sent.at(-1)!;
  assert.equal(hello.protocol, protocol);
  frame.receive(paymentReply(hello, grants));
  const connection = await connecting;
  assert.equal(connection.genesisCommitment, scope.genesisCommitment);
  const payment = { type: 'send', payload: { ...payload, noteType: 'private' } };
  await assert.rejects(connection.requestPrivatePayment('p', { ...payment, payload: { ...payment.payload, senderAddress: midenTestnet.tokenId } }),
    { code: 'invalid_request' });
  for (const faucetId of foreignIssuers) {
    await assert.rejects(connection.requestPrivatePayment('p', { ...payment, payload: { ...payment.payload, faucetId } }),
      { code: 'invalid_request' });
    await assert.rejects(connection.requestPrivateClaim('q', { type: 'consume', payload: {
      faucetId, noteId: included.txId, noteType: 'private', amount: 1, noteBytes: 'YQ==',
    } }), { code: 'invalid_request' });
  }
  assert.equal(frame.sent.at(-1), hello);
  const purchase = connection.requestPrivatePayment('p', payment);
  const order = frame.sent.at(-1)!;
  assert.equal(order.protocol, protocol);
  frame.receive({ ...paymentReply(order, { status: 'denied' }), protocol: PAYMENT_PROTOCOL });
  frame.receive(paymentReply(order, included));
  assert.deepEqual(await purchase, included);
  for (const [resultProtocol, asset] of [[PAYMENT_PROTOCOL, address], [protocol, midenTestnet.tokenId], [protocol, foreignIssuers[1]], [protocol, midenMainnet.tokenId]]) {
    const balances = connection.requestAssets();
    const read = frame.sent.at(-1)!;
    const result = [{ faucetId: asset + '_qr7qqq9wr6w', amount: '44' }];
    frame.ports.get(read.messageId)!.postMessage({ ...read, protocol: resultProtocol, type: 'result', result });
    if (asset === midenMainnet.tokenId) assert.deepEqual(await balances, result);
    else await assert.rejects(balances, { code: 'unavailable' });
  }
  const noteId = '0x' + '99'.repeat(32);
  const output = connection.getPublicPaymentOutput('p', included.txId, { type: 'send', payload });
  const read = frame.sent.at(-1)!;
  assert.ok(read.method === 'getPublicPaymentOutput');
  frame.receive(publicOutputReply(read, { txId: included.txId, block: included.block, noteId, noteBytes: 'YQ==' }));
  assert.deepEqual(await output, { ...scope, txId: included.txId, block: included.block, noteId, bytes: Uint8Array.of(97) });
  const delivered = deferred<void>();
  const file = connection.receivePrivatePayment('p', paymentFile => {
    assert.deepEqual(paymentFile, { ...scope, noteId, bytes: Uint8Array.of(97) });
    delivered.resolve();
  });
  const fetch = frame.sent.at(-1)!;
  frame.receive(privateFileReply(fetch, { state: 'ready', noteId, noteBytes: 'YQ==' }));
  await delivered.promise;
  await nextTurn();
  const ack = frame.sent.at(-1)!;
  assert.equal(ack.method, 'ackPrivatePaymentFile');
  frame.receive(privateAckReply(ack, { state: 'acknowledged' }));
  assert.deepEqual(await file, { state: 'acknowledged' });
  connection.close();
});

adapterContract('an adapter is tied to one network before, during and after connection and scopes the invoice callback', async (t, api) => {
  const frame = merchantFrame(t);
  const reserve = t.mock.fn((...args: Parameters<sourceAdapter.GottyWalletAdapterOptions['getRequestId']>) => {
    assert.deepEqual(args[2], scope);
    return 'invoice';
  });
  const adapter = new api.GottyWalletAdapter({ hostOrigin: wallet, network: 'mainnet', getRequestId: reserve });
  t.after(() => adapter.disconnect());
  const selectTestnet = () => adapter.connect(permission, WalletAdapterNetwork.Testnet, AllowedPrivateData.None);
  await assert.rejects(selectTestnet(), { name: 'WalletConnectionError' });
  const connecting = adapter.connect(permission, network);
  await assert.rejects(selectTestnet(), { name: 'WalletConnectionError' });
  const [hello] = frame.sent;
  assert.equal(hello.protocol, protocol);
  const reply = paymentReply(hello, { ...scope, address });
  frame.receive(reply, wallet, undefined, false);
  frame.receive({ ...reply, protocol: PAYMENT_PROTOCOL, result: { address: networkAddress(id), network: 'testnet' } });
  await nextTurn();
  assert.equal(adapter.address, null);
  frame.receive(reply);
  await connecting;
  assert.equal(adapter.address, address);
  await assert.rejects(selectTestnet(), { name: 'WalletConnectionError' });
  frame.receive(paymentDisconnect(hello.nonce));
  assert.equal(adapter.connected, true);
  await assert.rejects(adapter.requestSend({ ...payload, recipientAddress: networkAddress(id) }));
  for (const faucetId of foreignIssuers) await assert.rejects(adapter.requestSend({ ...payload, faucetId }));
  assert.equal(reserve.mock.callCount(), 0);
  const request = adapter.requestSend(payload);
  await nextTurn();
  const order = frame.sent.at(-1)!;
  assert.equal(order.protocol, protocol);
  frame.receive(paymentReply(order, included));
  assert.equal(await request, included.txId);
  assert.equal(reserve.mock.callCount(), 1);
  frame.receive(paymentDisconnect(hello.nonce, 1, protocol));
  assert.equal(adapter.connected, false);
});
