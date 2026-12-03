import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  AccountId, AccountVaultDelta, Felt, FeltArray, InputNote, MidenClient, Note, NoteAssets, NoteInclusionProof,
  NoteMetadata, NoteRecipient, NoteScript, NoteStorage, NoteTag, NoteType, OutputNote, VaultAsset, Word,
  type TransactionSummary,
} from '@miden-sdk/miden-sdk';
import { reviewNonFungibleClaimEffects } from '../src/miden/payment.ts';

test('a private NFA claim reconciles the complete signed input and vault with its fee note', async t => {
  const chain = await MidenClient.createMock();
  t.after(() => chain[Symbol.asyncDispose]());
  const owner = (await chain.accounts.create()).id();
  const issuer = AccountId.fromHex('0x3817b63f2cbdd551387e905c7b1a86');
  const native = AccountId.fromHex('0x4cbdcaffe75f0a317482224dae6436');
  const other = AccountId.fromHex('0x69817bcc6fb9f99127c2245f6979c5');
  const word = (limbs: bigint[]) => new Word(BigUint64Array.from(limbs));
  const nft = (id: AccountId, fourth = 0n) => VaultAsset.nonFungible({
    key: word([2494434n, 0n, id.suffix().asInt() | 1n, id.prefix().asInt()]), value: word([2494434n, 0n, 1n, fourth]),
  });
  const original = nft(issuer), fee = VaultAsset.fungible(native, 126n);
  const metadata = new NoteMetadata(issuer, NoteType.Private, NoteTag.withAccountTarget(owner));
  const recipient = NoteRecipient.fromScript(NoteScript.p2id(), new NoteStorage(new FeltArray([
    owner.suffix(), owner.prefix(), new Felt(0n), new Felt(0n),
  ])));
  const makeNote = (assets: VaultAsset[], meta = metadata) => new Note(new NoteAssets(assets), meta, recipient);
  const note = makeNote([original]);
  const proof = NoteInclusionProof.mockAtBlock(19);
  const input = InputNote.authenticated(note, proof);
  const script = await chain.compile.noteScript({ code: '@note_script\npub proc main exec.::miden::standards::notes::tx_fee::main end' });
  const feeRecipient = NoteRecipient.fromScript(script, new NoteStorage(new FeltArray([])));
  const feeNote = (assets: VaultAsset[], sender = owner) => new Note(new NoteAssets(assets),
    new NoteMetadata(sender, NoteType.Public, new NoteTag(0xfee)), feeRecipient);
  const outputs = [feeNote([fee])];
  const expected = {
    accountId: owner.toString(), feeFaucetId: native.toString(), inputId: note.id().toString(),
    inclusion: { block: proof.location().blockNum(), index: proof.location().blockNoteTreeIndex() },
    asset: { issuerId: issuer.toString(), vaultKey: original.vaultKey().toHex(), value: original.intoWord().toHex() },
  };

  // The write bindings have no vault-delta constructor. Take each generic Asset directly from
  // Miden's serialization of a one-asset note, independently of the reviewer's ABI encoding.
  const empty = Buffer.from(makeNote([]).serialize());
  function record(asset: VaultAsset): Buffer {
    const single = Buffer.from(makeNote([asset]).serialize());
    const count = empty.findIndex((byte, i) => byte !== single[i]);
    const end = count + 1 + single.length - empty.length;
    assert.equal(empty[count], 0);
    assert.equal(single[count], 1);
    assert.deepEqual(empty.subarray(count + 1), single.subarray(end));
    return single.subarray(count + 1, end);
  }
  function section(assets: VaultAsset[]) {
    const count = Buffer.alloc(2);
    count.writeUInt16LE(assets.length);
    return Buffer.concat([count, ...assets.map(record)]);
  }
  function proposed(added = [original], removed = [fee], fees = outputs, inputs = [input], account = owner) {
    const vault = AccountVaultDelta.deserialize(Buffer.concat([section(added), section(removed)]));
    return {
      inputNotes: () => ({ numNotes: () => inputs.length, getNote: (index: number) => inputs[index] }),
      outputNotes: () => ({ notes: () => fees.map(note => OutputNote.full(note)) }),
      accountDelta: () => ({ id: () => account, vault: () => vault }),
    } as unknown as TransactionSummary;
  }

  await t.test('charges the exact native fee and supports a fee-free claim', () => {
    assert.equal(reviewNonFungibleClaimEffects(proposed(), expected), 126n);
    assert.equal(reviewNonFungibleClaimEffects(proposed([original], [], []), expected), 0n);
  });
  await t.test('same vault key with a different fourth felt, substituted issuer, extra credit or reversed effects', () => {
    const changed = nft(issuer, 9n);
    assert.equal(changed.vaultKey().toHex(), expected.asset.vaultKey);
    assert.notEqual(changed.intoWord().toHex(), expected.asset.value);
    for (const added of [[changed], [nft(other)], [original, nft(other)]]) {
      assert.throws(() => reviewNonFungibleClaimEffects(proposed(added), expected), /differ/);
    }
    assert.throws(() => reviewNonFungibleClaimEffects(proposed([], [original, fee]), expected), /differ/);
    assert.throws(() => reviewNonFungibleClaimEffects(proposed(), {
      ...expected, asset: { ...expected.asset, vaultKey: nft(other).vaultKey().toHex() },
    }), /differ/);
  });
  await t.test('reconciles all fee effects, denomination and signed metadata', () => {
    const foreign = VaultAsset.fungible(other, 126n);
    for (const removed of [[], [VaultAsset.fungible(native, 125n)], [foreign], [fee, foreign]]) {
      assert.throws(() => reviewNonFungibleClaimEffects(proposed([original], removed), expected), /differ/);
    }
    for (const fees of [[], [feeNote([foreign])], [feeNote([fee], issuer)], [feeNote([fee, nft(other)])], [...outputs, ...outputs]]) {
      assert.throws(() => reviewNonFungibleClaimEffects(proposed([original], [fee], fees), expected), /differ/);
    }
  });
  await t.test('requires the selected account, the private input and its authenticated location', () => {
    assert.throws(() => reviewNonFungibleClaimEffects(proposed([original], [fee], outputs, [input], other), expected), /differ/);
    assert.throws(() => reviewNonFungibleClaimEffects(proposed(), {
      ...expected, inclusion: { ...expected.inclusion, block: expected.inclusion.block + 1 },
    }), /differ/);
    for (const inputs of [[], [input, input], [InputNote.unauthenticated(note)]]) {
      assert.throws(() => reviewNonFungibleClaimEffects(proposed([original], [fee], outputs, inputs), expected), /differ/);
    }
    const changedSender = makeNote([original], new NoteMetadata(other, NoteType.Private, NoteTag.withAccountTarget(owner)));
    assert.notEqual(changedSender.id().toString(), expected.inputId);
    assert.throws(() => reviewNonFungibleClaimEffects(proposed([original], [fee], outputs,
      [InputNote.authenticated(changedSender, proof)]), expected), /differ/);
    const publicInput = makeNote([original], new NoteMetadata(issuer, NoteType.Public, NoteTag.withAccountTarget(owner)));
    const publicExpected = { ...expected, inputId: publicInput.id().toString() };
    assert.throws(() => reviewNonFungibleClaimEffects(proposed([original], [fee], outputs,
      [InputNote.authenticated(publicInput, proof)]), publicExpected), /differ/);
  });
});
