import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  FaucetType, FeltArray, FungibleAsset, MidenClient, Note, NoteAssets, NoteMetadata,
  NoteRecipient, NoteScript, NoteStorage, NoteTag, NoteType, OutputNote,
  type AccountId, type RpcClient, type TransactionSummary, type Word,
} from '@miden-sdk/miden-sdk';
import type { Multisig } from '@openzeppelin/miden-multisig-client';
import type { Signer } from '@openzeppelin/guardian-client';
import { buildLocalProposal } from '../src/miden/proposals/local.ts';
import { reviewFungibleEffects, reviewPayment } from '../src/miden/transactions/vault-effects.ts';

test('a claim authenticates one unambiguous input and releases each native result on early exit', async t => {
  const released: string[] = [];
  const handle = (name: string) => ({ free() { released.push(name); } });
  const noteId = '0x' + '11'.repeat(32);
  const note = { ...handle('note'), id: () => ({ ...handle('id'), toString: () => noteId }) };
  const record = { ...handle('record'), isConsumed: () => false, isAuthenticated: () => false, toNote: () => note };
  const sync = t.mock.fn(async () => { throw new Error('Sync interrupted'); });
  const write = t.mock.fn(() => assert.fail('An unverified or canceled claim cannot write a note'));
  const client = { notes: { get: async () => record, import: write }, syncChain: sync } as unknown as MidenClient;
  const root = handle('root');
  const header = { ...handle('header'), blockNum: () => 7, noteRoot: () => root };
  const readBlock = t.mock.fn(async (height: number) => { assert.equal(height, 7); return header; });
  const proof = (position: number) => ({
    ...handle('proof'),
    location: () => ({ ...handle('location'), blockNum: () => 7, blockNoteTreeIndex: () => position }),
    notePath: () => ({ ...handle('path'), verify: (index: bigint, leaf: Word, target: object) =>
      index === 3n && leaf.toHex() === noteId && target === root }),
  });
  const row = { ...handle('row'), noteId: { ...handle('returnedId'), toString: () => noteId }, inclusionProof: proof(3) };
  const lookup = t.mock.fn(async () => [row]);
  const rpc = { getNotesById: lookup, getBlockHeaderByNumber: readBlock } as unknown as RpcClient;
  const prepare = (signal = new AbortController().signal) => buildLocalProposal(client, rpc,
    { accountId: 'payer' } as Multisig, { scheme: 'ecdsa' } as Signer, 1, 'base', { noteId }, signal);

  lookup.mock.mockImplementationOnce(async () => [row, { ...row, ...handle('extra') }]);
  await assert.rejects(prepare(), /could not be authenticated/i);
  assert.deepEqual(released.splice(0), ['extra', 'row', 'note', 'record']);
  lookup.mock.mockImplementationOnce(async () => [{ ...row, noteId: { ...handle('returnedId'), toString: () => 'another' } }]);
  await assert.rejects(prepare(), /could not be authenticated/i);
  assert.deepEqual(released.splice(0), ['returnedId', 'row', 'note', 'record']);
  const canceled = new AbortController();
  lookup.mock.mockImplementationOnce(async () => { canceled.abort(); return [row]; });
  await assert.rejects(prepare(canceled.signal), { name: 'AbortError' });
  assert.deepEqual(released.splice(0), ['row', 'note', 'record']);
  assert.equal(readBlock.mock.callCount(), 0);

  lookup.mock.mockImplementationOnce(async () => [{ ...row, inclusionProof: proof(4) }]);
  await assert.rejects(prepare(), /inclusion proof/i);
  assert.deepEqual(released.splice(0), ['path', 'root', 'header', 'location', 'proof', 'returnedId', 'row', 'note', 'record']);
  const duringBlock = new AbortController();
  readBlock.mock.mockImplementationOnce(async () => { duringBlock.abort(); return header; });
  await assert.rejects(prepare(duringBlock.signal), { name: 'AbortError' });
  assert.deepEqual(released.splice(0), ['header', 'location', 'proof', 'returnedId', 'row', 'note', 'record']);
  assert.equal(sync.mock.callCount(), 0);
  assert.equal(write.mock.callCount(), 0);

  await assert.rejects(prepare(), /sync interrupted/i);
  assert.deepEqual(released.splice(0), ['path', 'root', 'header', 'location', 'id', 'proof', 'returnedId', 'row', 'note', 'record']);
  record.isConsumed = () => true;
  await assert.rejects(prepare(), /no longer available/i);
  assert.deepEqual(released, ['record']);
  assert.equal(lookup.mock.callCount(), 6);
});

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
