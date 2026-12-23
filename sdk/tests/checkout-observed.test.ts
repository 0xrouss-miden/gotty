import assert from 'node:assert/strict';
import { IDBFactory } from 'fake-indexeddb';
import { createPaymentJournal } from '../src/dapp/journal.ts';
import { createPaymentJournal as createPackaged } from '@gotty/miden/dapp';
import { entryContracts } from './helpers/entry-contracts.ts';

const journalTest = entryContracts(createPaymentJournal, createPackaged);
const signal = new AbortController().signal;
const accountId = '0x' + '11'.repeat(15);
const key = { network: 'testnet', origin: 'https://merchant.example', accountId, requestId: 'original' } as const;
const fingerprint = 'a'.repeat(64);
const proposal = { version: 1, network: 'testnet', accountId, guardianCommitment: '0x' + '22'.repeat(32),
  proposalId: '0x' + '33'.repeat(32), nonce: 1, scanFrom: 11, approvalExpiresAt: 20 } as const;
const execution = { ...proposal, txId: '0x' + '44'.repeat(32), txExpiresAt: 19 };

journalTest('a tab that observed a payment cannot reserve it again after local storage disappears', async (_, create) => {
  globalThis.indexedDB = new IDBFactory();
  const payer = create(), reader = create();
  assert.ok(await payer.decide(key, fingerprint, { operation: proposal }));
  assert.deepEqual((await reader.get(key))?.operation, proposal);
  assert.equal(await reader.denyUnsigned!(key, fingerprint, proposal, signal), false);
  await reader.onOperationUpdate(execution, signal);
  assert.deepEqual((await payer.get(key))?.operation, proposal);
  await payer.onOperationUpdate(execution, signal);
  const received = await reader.get(key);
  assert.deepEqual(received?.operation, execution);
  Object.assign(received!.operation!, { txId: proposal.proposalId });
  assert.deepEqual((await reader.get(key))?.operation, execution);

  globalThis.indexedDB = new IDBFactory();
  await assert.rejects(reader.get(key), { fingerprint });
  assert.equal(await reader.decide(key, fingerprint, { operation: proposal }), false);
  for (const decision of [{ denied: true }, { operation: { ...execution, txExpiresAt: 18 } },
    { operation: { ...execution, txId: proposal.proposalId } }] as const) {
    globalThis.indexedDB = new IDBFactory();
    assert.ok(await create().decide(key, fingerprint, decision));
    await assert.rejects(reader.get(key), { fingerprint });
  }
  globalThis.indexedDB = new IDBFactory();
  const restored = create();
  assert.equal(await restored.get(key), undefined);
  assert.ok(await restored.decide(key, fingerprint, { operation: proposal }));
  await assert.rejects(reader.get(key), { fingerprint });
  await restored.onOperationUpdate(execution, signal);
  assert.deepEqual((await reader.get(key))?.operation, execution);
});

journalTest('half a transaction checkpoint cannot consume the order ID or close the unsigned reservation', async (_, create) => {
  const partial = [{ ...proposal, txId: execution.txId }, { ...proposal, txExpiresAt: execution.txExpiresAt }];
  for (const operation of partial) {
    globalThis.indexedDB = new IDBFactory();
    const journal = create();
    await assert.rejects(journal.decide(key, fingerprint, { operation }), /transaction ID and expiry/);
    assert.equal(await create().get(key), undefined);
    assert.ok(await journal.decide(key, fingerprint, { operation: proposal }));
    assert.equal(await journal.denyUnsigned!(key, fingerprint, operation, signal), false);
    assert.deepEqual((await create().get(key))?.operation, proposal);
  }
});

journalTest('a decision queued behind a read and database deletion cannot replace the payment just observed', async (_, create) => {
  globalThis.indexedDB = new IDBFactory();
  const payer = create(), reader = create();
  assert.ok(await payer.decide(key, fingerprint, { operation: execution }));
  const reading = reader.get(key);
  const clear = indexedDB.deleteDatabase('gotty-dapp-payments-v1');
  const saving = reader.decide(key, fingerprint, { operation: proposal });
  assert.deepEqual((await reading)?.operation, execution);
  assert.equal(await saving, false);
  assert.equal(clear.readyState, 'done');
  assert.equal(await create().get(key), undefined);
  await assert.rejects(reader.get(key), { fingerprint });
});

journalTest('other tabs can see an unsigned refusal but neither tab can reopen a known denial after storage loss', async (_, create) => {
  for (const refusedSignature of [true, false]) {
    globalThis.indexedDB = new IDBFactory();
    const payer = create(), reader = create();
    if (refusedSignature) {
      assert.ok(await payer.decide(key, fingerprint, { operation: proposal }));
      assert.deepEqual((await reader.get(key))?.operation, proposal);
      assert.ok(await payer.denyUnsigned!(key, fingerprint, proposal, signal));
    } else assert.ok(await payer.decide(key, fingerprint, { denied: true }));
    assert.equal((await reader.get(key))?.denied, true);
    globalThis.indexedDB = new IDBFactory();
    for (const tab of [reader, payer]) {
      await assert.rejects(tab.get(key), { fingerprint });
      assert.equal(await tab.decide(key, fingerprint, { operation: proposal }), false);
    }
    assert.ok(await create().decide(key, fingerprint, { operation: proposal }));
    for (const tab of [reader, payer]) await assert.rejects(tab.get(key), { fingerprint });
  }
});
