import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AccountBuilder, AccountStorageMode, FaucetType, MidenClient, TransactionSummary, Word } from '@miden-sdk/miden-sdk';
import { buildConsumeNotesTransactionRequest, createMultisigAccount, executeForSummaryAtTip } from '@openzeppelin/miden-multisig-client';
import { verifyPaymentAccount } from '../src/miden/transactions/account-effects.ts';

test('a first claim deploys exactly the registered signer policy and code', async t => {
  const client = await MidenClient.createMock();
  t.after(() => client[Symbol.asyncDispose]());
  const word = (n: bigint) => new Word(new BigUint64Array([n, 0n, 0n, 0n]));
  const signer = word(17n);
  const { account } = await createMultisigAccount(client, {
    threshold: 1, signerCommitments: [signer.toHex()], guardianCommitment: word(23n).toHex(),
    signatureScheme: 'ecdsa', storageMode: 'private',
  });
  const faucet = await client.accounts.create({ type: FaucetType.FungibleFaucet, symbol: 'TEST', decimals: 6, maxSupply: 1000n });
  await client.transactions.mint({ account: faucet.id(), to: account.id(), amount: 550n, type: 'public' });
  await client.proveBlock();
  await client.syncChain();
  const [record] = await client.notes.listAvailable({ account: account.id() });
  const accountId = account.id().toString();
  const { request } = await buildConsumeNotesTransactionRequest(client, [record.id()!.toString()], { accountId });
  const first = await executeForSummaryAtTip(client, accountId, request);
  verifyPaymentAccount(first, account, 'claim');
  assert.throws(() => verifyPaymentAccount(first, account, 'send'), /differs/);

  const delta = first.accountDelta();
  const raw = Buffer.from(first.serialize());
  const deltaBytes = Buffer.from(delta.serialize());
  const offset = raw.indexOf(deltaBytes);
  assert.ok(offset >= 0);
  const storage = Buffer.from(delta.storage().serialize());
  const vault = Buffer.from(delta.vault().serialize());
  const policy = Buffer.from(storage);
  const signerOffset = policy.indexOf(signer.serialize());
  assert.ok(signerOffset >= 0);
  policy.set(word(18n).serialize(), signerOffset);

  const id = deltaBytes.subarray(0, 15);
  const code = deltaBytes.subarray(id.length + storage.length + vault.length, -8);
  const nonce = deltaBytes.subarray(-8);
  function reviewWith(storagePatch: Uint8Array, codePatch: Uint8Array) {
    const changed = TransactionSummary.deserialize(Buffer.concat([
      raw.subarray(0, offset), id, storagePatch, vault, codePatch, nonce, raw.subarray(offset + deltaBytes.length),
    ]));
    verifyPaymentAccount(changed, account, 'claim');
  }
  assert.throws(() => reviewWith(policy, code), /differs/);
  assert.throws(() => reviewWith(storage, Uint8Array.of(0)), /differs/);

  // An empty, freshly seeded v1 account frames its code with an 18-byte prefix and a
  // 41-byte nonce/seed tail. This gives us different valid code for the same proposed payment.
  const other = new AccountBuilder(new Uint8Array(32).fill(38)).storageMode(AccountStorageMode.public())
    .withNoAuthComponent().withBasicWalletComponent().buildWithoutSchemaCommitment().account;
  assert.notEqual(other.code().commitment().toHex(), account.code().commitment().toHex());
  assert.throws(() => reviewWith(storage, Buffer.concat([Uint8Array.of(1), other.serialize().subarray(18, -41)])), /differs/);
});
