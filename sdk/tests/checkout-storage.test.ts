import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { mainnetGenesis } from '../src/miden/deployment.ts';
import { IDBFactory } from 'fake-indexeddb';
import { checkJournalConnection, createPaymentJournal, UnavailableReservation } from '../src/dapp/journal.ts';
import { createPrivatePaymentOutbox, type SavedPrivatePayment } from '../src/dapp/outbox.ts';

// Each test gets a fresh origin. Independent journal instances share its durable rows, never their session maps.
beforeEach(() => { globalThis.indexedDB = new IDBFactory(); });
const signal = new AbortController().signal;
const accountId = '0x' + '11'.repeat(15);
const key = { network: 'testnet', origin: 'https://merchant.example', accountId, requestId: 'original' } as const;
const fingerprint = 'a'.repeat(64);
const operation = { version: 1, network: 'testnet', accountId, guardianCommitment: '0x' + '22'.repeat(32),
  proposalId: '0x' + '33'.repeat(32), nonce: 1, scanFrom: 11, approvalExpiresAt: 20 } as const;
const execution = { ...operation, txId: '0x' + '44'.repeat(32), txExpiresAt: 19 };

test('only the tab that reserved the order can checkpoint it, even after a late review write', async () => {
  const tabs = [createPaymentJournal(), createPaymentJournal()];
  const won = await Promise.all(tabs.map(tab => tab.decide(key, fingerprint, { operation })));
  assert.equal(won.filter(Boolean).length, 1);
  const winner = tabs[won.indexOf(true)], other = tabs[won.indexOf(false)];
  assert.equal(await other.decide({ ...key, requestId: 'another' }, fingerprint, { operation }), false);
  await other.onOperationUpdate(execution, signal);
  assert.deepEqual((await winner.get(key))?.operation, operation);
  assert.throws(() => checkJournalConnection(winner, operation), /same payment journal/);
  await winner.onOperationUpdate(operation, signal);
  checkJournalConnection(winner, operation);
  await winner.onOperationUpdate(execution, signal);
  await winner.onOperationUpdate(operation, signal);
  await winner.onOperationUpdate(execution, signal);
  assert.equal(await winner.denyUnsigned!(key, fingerprint, operation, signal), false);
  for (const change of [{ nonce: 2 }, { txId: operation.proposalId }, { txExpiresAt: 17 }, { txExpiresAt: undefined }]) {
    await assert.rejects(async () => winner.onOperationUpdate({ ...execution, ...change }, signal), UnavailableReservation);
  }
  const restored = createPaymentJournal();
  assert.deepEqual((await restored.get(key))?.operation, execution);
  assert.equal(await restored.get({ ...key, origin: 'https://another.example' }), undefined);
  assert.equal(await restored.get({ ...key, accountId: '0x' + '55'.repeat(15) }), undefined);
});

test('only a matching unsigned refusal closes the reservation and the order stays terminal after reload', async () => {
  const journal = createPaymentJournal();
  await assert.rejects(journal.decide({ ...key, accountId: 'different' }, fingerprint, { operation }), /different account/);
  assert.ok(await journal.decide(key, fingerprint, { operation }));
  assert.equal(await journal.denyUnsigned!(key, 'another', operation, signal), false);
  assert.equal(await journal.denyUnsigned!(key, fingerprint, execution, signal), false);
  assert.equal(await journal.denyUnsigned!(key, fingerprint, { ...operation, nonce: 2 }, signal), false);
  assert.equal(await createPaymentJournal().denyUnsigned!(key, fingerprint, operation, signal), false);
  assert.ok(await journal.denyUnsigned!(key, fingerprint, operation, signal));
  await journal.onOperationUpdate(execution, signal);
  const restored = createPaymentJournal();
  assert.equal((await restored.get(key))?.denied, true);
  assert.equal((await restored.get(key))?.operation, undefined);
  assert.equal(await restored.decide(key, fingerprint, { operation }), false);
});

test('a storage refusal is not an existing reservation and allows the original order to be saved later', async t => {
  const journal = createPaymentJournal();
  const denied = new DOMException('Storage disabled', 'SecurityError');
  const open = t.mock.method(indexedDB, 'open', () => { throw denied; });
  await assert.rejects(journal.decide(key, fingerprint, { operation }), error => error === denied);
  open.mock.restore();
  assert.equal(await journal.get(key), undefined);
  assert.equal(await journal.decide(key, fingerprint, { operation }), true);
  assert.deepEqual((await createPaymentJournal().get(key))?.operation, operation);
});

test('losing storage or switching wallets mid-write never validates the next checkout checkpoint', async () => {
  const journal = createPaymentJournal();
  assert.ok(await journal.decide(key, fingerprint, { operation }));
  const life = new AbortController();
  const saving = journal.onOperationUpdate(execution, life.signal);
  life.abort();
  await assert.rejects(async () => saving, { name: 'AbortError' });
  assert.deepEqual((await journal.get(key))?.operation, operation);
  globalThis.indexedDB = new IDBFactory();
  await assert.rejects(journal.get(key), UnavailableReservation);
  await assert.rejects(async () => journal.onOperationUpdate(execution, signal), UnavailableReservation);
  assert.equal(await journal.decide(key, fingerprint, { operation }), false);
  assert.equal(await createPaymentJournal().get(key), undefined);
});

function payment(): SavedPrivatePayment {
  return { key, fingerprint, operation, file: { senderId: accountId, proposalId: operation.proposalId,
    recipientId: '0x' + '77'.repeat(15), noteId: '0x' + '88'.repeat(32), faucetId: '0x' + '99'.repeat(15),
    amount: 10n, bytes: Uint8Array.of(1, 2, 3) } };
}

test('the first private file survives retries and only its exact bytes can be acknowledged after reload', async () => {
  const outbox = createPrivatePaymentOutbox();
  const original = payment();
  await assert.rejects(outbox.acknowledge(original, signal), /same private payment file/);
  const saving = outbox.save({ ...original, acknowledged: true }, signal);
  original.file.bytes.fill(0);
  await saving;
  const reopened = createPrivatePaymentOutbox();
  assert.deepEqual(await reopened.get(key), payment());
  for (const changed of [original, { ...payment(), fingerprint: 'different' }, { ...payment(), operation: execution },
    { ...payment(), file: { ...payment().file, amount: 1n } }]) {
    await assert.rejects(reopened.save(changed, signal), /same private payment file/);
    await assert.rejects(reopened.acknowledge(changed, signal), /same private payment file/);
  }
  await assert.rejects(outbox.save({ ...original, key: { ...key, accountId: 'different' } }, signal), /different account/);
  await assert.rejects(outbox.save({ ...original, key: { ...key, requestId: 'another' } }, signal), { name: 'ConstraintError' });
  await assert.rejects(reopened.acknowledge(payment(), AbortSignal.abort()), { name: 'AbortError' });
  assert.equal((await outbox.get(key))?.acknowledged, undefined);
  await reopened.acknowledge(payment(), signal);
  await outbox.save(payment(), signal);
  await outbox.acknowledge(payment(), signal);
  assert.deepEqual(await reopened.get(key), { ...payment(), acknowledged: true });
});

test('network switches isolate identical proposal, order and note IDs across reloads while retaining the legacy stores', async () => {
  const scope = { network: 'mainnet', genesisCommitment: mainnetGenesis } as const;
  const mainKey = { ...key, ...scope };
  const mainOperation = { ...operation, ...scope, version: 2 } as const;
  const journal = createPaymentJournal();
  const outbox = createPrivatePaymentOutbox();
  const original = payment();
  const mainPayment = { ...original, key: mainKey, operation: mainOperation, file: { ...original.file, ...scope, bytes: Uint8Array.of(9) } };
  assert.ok(await journal.decide(key, fingerprint, { operation }));
  await outbox.save(original, signal);
  assert.equal(await journal.get(mainKey), undefined);
  assert.equal(await outbox.get(mainKey), undefined);
  await assert.rejects(journal.decide(mainKey, fingerprint, { operation }), /different account/);
  await assert.rejects(outbox.save({ ...mainPayment, operation }, signal), /different account/);
  await assert.rejects(outbox.save({ ...mainPayment, file: original.file }, signal), /different account/);
  await assert.rejects(outbox.save({ ...original, file: mainPayment.file }, signal), /different account/);
  assert.ok(await journal.decide(mainKey, fingerprint, { operation: mainOperation }));
  await outbox.save(mainPayment, signal);
  await journal.onOperationUpdate(execution, signal);
  assert.throws(() => checkJournalConnection(journal, mainOperation));
  assert.deepEqual((await journal.get(mainKey))?.operation, mainOperation);
  await journal.onOperationUpdate(mainOperation, signal);
  checkJournalConnection(journal, mainOperation);
  assert.ok(await journal.denyUnsigned!(mainKey, fingerprint, mainOperation, signal));
  await outbox.acknowledge(mainPayment, signal);
  const reopened = createPaymentJournal();
  assert.equal((await reopened.get(mainKey))?.denied, true);
  assert.deepEqual((await reopened.get(key))?.operation, execution);
  assert.deepEqual(await createPrivatePaymentOutbox().get(mainKey), { ...mainPayment, acknowledged: true });
  assert.deepEqual(await createPrivatePaymentOutbox().get(key), original);
  const other = { ...mainKey, genesisCommitment: operation.proposalId };
  await assert.rejects(reopened.get(other), /Invalid payment network/);
  await assert.rejects(reopened.decide(other, fingerprint, { denied: true }), /Invalid payment network/);
  await assert.rejects(outbox.get(other), /Invalid payment network/);
  await assert.rejects(outbox.save({ ...mainPayment, key: other }, signal), /Invalid payment network/);
  const names = (await indexedDB.databases()).map(row => row.name);
  assert.ok(names.includes('gotty-dapp-payments-v1') && names.includes('gotty-private-payment-outbox-v1'));
  assert.equal(names.length, 4);
});
