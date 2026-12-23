import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkoutOrders } from '../src/dapp/checkout.ts';
import { privateSendFingerprint } from '../src/dapp/delivery.ts';
import type { PaymentJournal } from '../src/dapp/journal.ts';
import { createOrders } from '../src/dapp/orders.ts';
import { copyPrivatePayment, copyPublicPayment } from '../src/dapp/payment.ts';
import { createGuardianFixture } from './helpers/swap-fixture.ts';

const origin = 'https://merchant.example';
const signal = new AbortController().signal;
const accountId = '0x9aa0b2fbbbf70d416310f9553d4772';
const recipientId = '0x1f54dec1b1066fc120cf25e9d6731a';
const faucetId = '0x05374baea7087bd11e1e860eb0b698';
const key = { network: 'testnet', origin, accountId, requestId: 'original' } as const;
const proposal = { version: 1, network: 'testnet', accountId, guardianCommitment: '0x' + '11'.repeat(32),
  proposalId: '0x' + '22'.repeat(32), nonce: 1, scanFrom: 10, approvalExpiresAt: 16 } as const;
const transaction = { ...proposal, txId: '0x' + '33'.repeat(32), txExpiresAt: 20 };
const unexpected = async () => assert.fail('This status read must never authorize, reserve, deliver or sign.');
const journal: PaymentJournal = { get: async () => undefined, decide: unexpected, onOperationUpdate: unexpected };
const delivery = { reviewing: () => false, existing: unexpected, file: unexpected, acknowledge: unexpected };
const context = { origin, check: () => {}, sessionLifetime: signal, signal, delivery };

function payment(senderAddress: string, recipientAddress: string, issuer: string, noteType = 'public') {
  return { type: 'send', payload: { senderAddress, recipientAddress, faucetId: issuer, noteType, amount: 1 } };
}

test('revoking a checkout interrupts preparation before it can request approval', async t => {
  const { session, maker, pay, approvals } = await createGuardianFixture(t);
  const grant = new AbortController();
  t.mock.method(session, 'prepareSend', async ({ signal }: { signal: AbortSignal }) => {
    assert.equal(signal, grant.signal);
    grant.abort();
    signal.throwIfAborted();
  });
  const host = checkoutOrders({ session, journal, reviewRequest: () => true, confirmPayment: unexpected },
    origin, grant.signal, () => grant.signal.throwIfAborted());
  await assert.rejects(host.requestPayment('order', payment(session.id, maker.id().toString(), pay.faucetId)), { name: 'AbortError' });
  assert.equal(approvals.mock.callCount(), 0);
});

test('a checkout cannot replace a wallet review and reports the conflict only to the host', async t => {
  const { session, maker, pay, approvals } = await createGuardianFixture(t);
  const to = maker.id().toString();
  const original = await session.prepareSend({ to, amount: 5n, faucetId: pay.faucetId });
  const onPreparationError = t.mock.fn();
  const host = checkoutOrders({ session, journal, reviewRequest: () => true, confirmPayment: unexpected, onPreparationError },
    origin, signal, () => {});
  await assert.rejects(host.requestPayment('order', payment(session.id, to, pay.faucetId)), { code: 'account_busy' });
  assert.equal(onPreparationError.mock.callCount(), 1);
  // A displaced review would fail lookup before reaching the caller's cancellation check.
  await assert.rejects(session.authorize(original.id, AbortSignal.abort()), { name: 'AbortError' });
  assert.equal(approvals.mock.callCount(), 0);
});

test('standard BasicWallet recipient routes are accepted in both payment envelopes', () => {
  const recipient = 'mtst1aq04fhkpkyrxlsfqeuj7n4nnrg7fhlmu_qr7qqq9wr6w';
  assert.ok(copyPublicPayment(payment(accountId, recipient, faucetId)));
  assert.ok(copyPrivatePayment(payment(accountId, recipient, faucetId, 'private')));
  assert.equal(copyPublicPayment(payment(accountId, recipient + 'x', faucetId)), undefined);
});

test('a receipt past the approval window cannot become an included order', async () => {
  const receipt = { proposalId: proposal.proposalId, txId: transaction.txId, block: 19 };
  const session = { id: accountId, authorize: unexpected, getOperationStatus: async () => ({ status: 'confirmed', receipt } as const) };
  const orders = createOrders({ ...context, session, send: undefined,
    journal: { ...journal, get: async () => ({ fingerprint: 'a'.repeat(64), operation: transaction }) } });
  assert.deepEqual(await orders.getStatus(key.requestId, []), { status: 'confirmed' });
  receipt.block = 16;
  assert.deepEqual(await orders.getStatus(key.requestId, []), { status: 'included', txId: transaction.txId, block: 16 });
});

test('a private order replay and a status lookup recover the same funded receipt without another review', async () => {
  const receipt = { proposalId: proposal.proposalId };
  const session = { id: accountId, authorize: unexpected, getOperationStatus: async () => ({ status: 'confirmed', receipt } as const) };
  const fingerprint = await privateSendFingerprint(key, recipientId, faucetId, 1n);
  const funded = { status: 'included', txId: transaction.txId, block: 14 } as const;
  const orders = createOrders({ ...context, session, send: { recipientId }, delivery: { ...delivery, existing: async () => funded },
    journal: { ...journal, get: async () => ({ fingerprint, operation: proposal }) } });
  assert.deepEqual(await orders.getStatus(key.requestId, []), { status: 'unknown' });
  assert.deepEqual(await orders.getStatus(key.requestId, ['privateP2idSend']), funded);
  assert.deepEqual(await orders.place({ key, fingerprint }, unexpected), funded);
});
