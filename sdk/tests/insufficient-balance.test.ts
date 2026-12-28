import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AssetVault } from '@miden-sdk/miden-sdk';
import { InsufficientBalanceError, PilotError } from '@gotty/miden';
import { previewWithBaseFee } from './helpers/base-fee.ts';
import { createGuardianFixture } from './helpers/guardian-fixture.ts';

test('each payment and swap review tells a missing asset apart from a missing fee', async t => {
  const { approvals, device, full, maker, noteId, offeredToken, pay, post, session } = await createGuardianFixture(t);
  const published = post.mock.callCount();
  const to = maker.id().toString(), faucetId = pay.faucetId, confirmDisclosure = () => true;
  const save = async () => assert.fail('An unaffordable operation asked for a backup');
  const send = (amount: bigint) => session.prepareSend({ to, amount, faucetId, reusePendingProposal: false });
  const privateSend = (amount: bigint) => session.preparePrivateFungibleSend({
    to, assets: [{ faucetId, amount }], confirmDisclosure, saveNoteFile: save });
  const swapOffer = (amount: bigint) => session.prepareSwapOffer({ offer: { faucetId, amount },
    request: { faucetId: offeredToken.id().toString(), amount: 1n }, confirmDisclosure, saveOfferFiles: save });
  const swapFill = (reusePendingProposal = false) => session.prepareSwapFill({
    noteId, noteBytes: Uint8Array.from(full), confirmDisclosure, reusePendingProposal });

  async function rejects(review: Promise<unknown>, reason: InsufficientBalanceError['reason'], message: string, cause?: RegExp) {
    await assert.rejects(review, error => {
      assert.ok(error instanceof InsufficientBalanceError && error instanceof PilotError, String(error));
      assert.deepEqual([error.name, error.code, error.reason, error.message],
        ['InsufficientBalanceError', 'insufficient_balance', reason, message]);
      if (cause) assert.match(String(error.cause), cause);
      return true;
    });
  }

  // The account holds 100 units of the payment asset and none of the native one.
  await t.test('the asset does not cover the amount', async t => {
    const preview = t.mock.method(device.transactions, 'preview');
    await rejects(send(101n), 'asset', 'Insufficient balance.');
    await rejects(privateSend(101n), 'asset', 'Insufficient funds for the private payment.');
    await rejects(swapOffer(101n), 'asset', 'Insufficient balance for the offered swap asset.');
    t.mock.method(AssetVault.prototype, 'getBalance', () => pay.amount - 1n);
    await rejects(swapFill(), 'asset', 'Insufficient balance for the requested swap asset.');
    assert.equal(preview.mock.callCount(), 0, 'Miden would report a missing asset with the same error as a missing fee.');
  });

  await t.test('the asset covers the amount but the native balance does not cover the fee', async t => {
    t.mock.method(device.transactions, 'preview', previewWithBaseFee(device, 1));
    // Guardian already holds a proposal for this swap. Reusing it executes the transaction again.
    for (const prepare of [() => send(100n), () => privateSend(100n), () => swapOffer(100n), () => swapFill(), () => swapFill(true)]) {
      await rejects(prepare(), 'fee', 'Insufficient native balance to pay the transaction fee.', /TRANSACTION_EXECUTION_FAILED/);
    }
  });

  await t.test('another execution failure keeps its own error', async t => {
    let failure: unknown;
    t.mock.method(device.transactions, 'preview', async () => { throw failure; });
    for (failure of [new Error('TRANSACTION_EXECUTION_FAILED: assertion failed with error code: 1'), { message: 1 }, null, undefined]) {
      await assert.rejects(send(100n), error => error === failure);
    }
  });

  // A rejected review leaves the account free and never reaches the wallet or Guardian.
  assert.deepEqual([approvals.mock.callCount(), post.mock.callCount()], [0, published]);
  session.cancelReview((await send(100n)).id);
});
