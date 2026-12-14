import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  FaucetType, FeltArray, FungibleAsset, MidenClient, Note, NoteAssets, NoteMetadata,
  NoteRecipient, NoteScript, NoteStorage, NoteTag, NoteType, OutputNote,
  type AccountId, type TransactionSummary,
} from '@miden-sdk/miden-sdk';
import { reviewFungibleEffects, reviewPayment } from '../src/miden/transactions/vault-effects.ts';

// The bindings only deserialize transaction summaries. Compose their read interface with real
// note commitments and assets so the test can independently vary a proposed account effect.
function summary(inputs: Note[], outputs: Note[], added: FungibleAsset[], removed: FungibleAsset[], nftChanges = 0): TransactionSummary {
  return {
    accountDelta: () => ({
      vault: () => ({
        numAssets: () => added.length + removed.length + nftChanges,
        addedFungibleAssets: () => added, removedFungibleAssets: () => removed,
      }),
    }),
    inputNotes: () => ({ numNotes: () => inputs.length, getNote: (index: number) => inputs[index] }),
    outputNotes: () => ({ notes: () => outputs.map(note => OutputNote.full(note)) }),
  } as unknown as TransactionSummary;
}

test('the review binds the payment note and reconciles every issuer, including the native fee', async t => {
  const chain = await MidenClient.createMock();
  t.after(() => chain[Symbol.asyncDispose]());
  const owner = (await chain.accounts.create()).id();
  const recipient = (await chain.accounts.create()).id();
  const createFaucet = () => chain.accounts.create({ type: FaucetType.FungibleFaucet, symbol: 'SAME', decimals: 4, maxSupply: 999_999n });
  const native = (await createFaucet()).id();
  const other = (await createFaucet()).id();
  const feeScript = await chain.compile.noteScript({ code: '@note_script\npub proc main exec.::miden::standards::notes::tx_fee::main end' });
  const asset = (id: AccountId, amount: bigint) => new FungibleAsset(id, amount);
  function transfer(id: AccountId, amount: bigint) {
    return new Note(new NoteAssets([asset(id, amount)]), new NoteMetadata(owner, NoteType.Private, NoteTag.withAccountTarget(recipient)),
      NoteRecipient.fromScript(NoteScript.p2id(), new NoteStorage(new FeltArray([recipient.suffix(), recipient.prefix()]))));
  }
  function fee(id: AccountId, amount: bigint, script = feeScript) {
    return new Note(new NoteAssets([asset(id, amount)]), new NoteMetadata(owner, NoteType.Public, new NoteTag(0xfee)),
      NoteRecipient.fromScript(script, new NoteStorage(new FeltArray([]))));
  }

  const payment = transfer(other, 50n);
  const realFee = fee(native, 7n);
  const send = { kind: 'send' as const, accountId: owner.toString(), noteId: payment.id().toString(),
    faucetId: other.toString(), amount: 50n, feeFaucetId: native.toString() };
  const removals = [asset(other, 50n), asset(native, 7n)];
  const reviewSend = (outputs: Note[], removed = removals, nftChanges = 0) =>
    reviewPayment(summary([], outputs, [], removed, nftChanges), send);

  assert.equal(reviewSend([payment, realFee]), 7n);
  assert.equal(reviewSend([payment], [asset(other, 50n)]), 0n);
  assert.throws(() => reviewSend([transfer(native, 50n), realFee]), /differ/);
  assert.throws(() => reviewSend([payment, fee(other, 7n)]), /differ/);
  assert.throws(() => reviewSend([payment, fee(native, 7n, NoteScript.p2id())]), /differ/);
  assert.throws(() => reviewSend([payment, realFee, transfer(other, 1n)]), /differ/);
  assert.throws(() => reviewSend([payment, realFee], [asset(native, 57n)]), /differ/);
  assert.throws(() => reviewSend([payment, realFee], removals, 1), /differ/);

  const claim = { ...send, kind: 'claim' as const };
  assert.equal(reviewPayment(summary([payment], [realFee], [asset(other, 50n)], [asset(native, 7n)]), claim), 7n);
  assert.throws(() => reviewPayment(summary([payment], [realFee], [asset(other, 43n)], []), claim), /differ/);
  assert.throws(() => reviewPayment(summary([payment, payment], [realFee], [asset(other, 50n)], [asset(native, 7n)]), claim), /differ/);
  const nativePayment = transfer(native, 7n);
  assert.equal(reviewPayment(summary([nativePayment], [realFee], [], []), {
    ...claim, noteId: nativePayment.id().toString(), amount: 7n, faucetId: native.toString(),
  }), 7n);

  for (const gross of [5n, 7n, 12n]) {
    const credits = new NoteAssets([asset(native, gross), asset(other, 50n)]);
    const note = new Note(credits, payment.metadata(), payment.recipient());
    const expected = { accountId: owner.toString(), feeFaucetId: native.toString(), inputId: note.id().toString(),
      changes: [[native.toString(), gross], [other.toString(), 50n]] as const };
    const net = gross - 7n;
    const added = net > 0n ? [asset(native, net), asset(other, 50n)] : [asset(other, 50n)];
    const removed = net < 0n ? [asset(native, -net)] : [];
    assert.equal(reviewFungibleEffects(summary([note], [realFee], added, removed), expected), 7n);
    // Charging any part of the native fee against the other issuer changes the signed credit.
    assert.throws(() => reviewFungibleEffects(summary([note], [realFee], [asset(native, gross), asset(other, 43n)], []), expected), /differ/);
  }
});
