import { hex } from '@scure/base';
import { AccountId, NoteTag, NoteType, type FungibleAsset, type TransactionSummary } from '@miden-sdk/miden-sdk';
import { PilotError } from './errors.ts';
import { withNoteHandles, type OwnNoteHandle } from './note-file.ts';

// miden-sdk 0.17.8, miden::standards::notes::tx_fee::main. The tag alone is caller-controlled.
const TX_FEE_SCRIPT_ROOT = '0xc37eff1b503b0eb3630b85744a1f61b80a30f2798f5ab74b502dd4812d493999';

type Payment = {
  kind: 'send' | 'claim';
  accountId: string;
  noteId: string;
  faucetId: string;
  amount: bigint;
  feeFaucetId: string;
  inclusion?: { block: number; index: number };
};

function mismatch(): never {
  throw new PilotError('The proposed notes or account changes differ from the payment being reviewed.');
}

export function reviewPayment(summary: TransactionSummary, payment: Payment): bigint {
  const send = payment.kind === 'send';
  return reviewFungibleEffects(summary, {
    accountId: payment.accountId, feeFaucetId: payment.feeFaucetId,
    inputId: send ? undefined : payment.noteId, outputId: send ? payment.noteId : undefined, inclusion: payment.inclusion,
    changes: [[payment.faucetId, send ? -payment.amount : payment.amount]],
  });
}

type ExpectedNotes = {
  accountId: string; feeFaucetId: string; inputId?: string; outputId?: string;
  inclusion?: { block: number; index: number };
};

function reviewNotes(summary: TransactionSummary, expected: ExpectedNotes, own: OwnNoteHandle) {
  const inputs = own(summary.inputNotes());
  if (Number(inputs.numNotes()) !== (expected.inputId ? 1 : 0)) mismatch();
  const input = expected.inputId ? own(inputs.getNote(0)) : undefined;
  if (input) {
    if (own(input.id()).toString() !== expected.inputId) mismatch();
    if (expected.inclusion) {
      const proof = input.proof();
      if (!proof) mismatch();
      const position = own(own(proof).location());
      if (position.blockNum() !== expected.inclusion.block || position.blockNoteTreeIndex() !== expected.inclusion.index) mismatch();
    }
  }

  let foundPayment = false;
  let feeAsset: FungibleAsset | undefined;
  const outputs = own(summary.outputNotes());
  for (const output of outputs.notes().map(own)) {
    if (expected.outputId && own(output.id()).toString() === expected.outputId) {
      if (foundPayment) mismatch();
      foundPayment = true;
      continue;
    }

    // Guardian's built-in builders produce a full public TX_FEE note when a fee is charged.
    const full = output.intoFull();
    if (!full) mismatch();
    own(full);
    if (feeAsset) mismatch();
    const metadata = own(full.metadata());
    const recipient = own(full.recipient());
    const script = own(recipient.script());
    if (own(script.root()).toHex() !== TX_FEE_SCRIPT_ROOT || metadata.noteType() !== NoteType.Public ||
        own(metadata.sender()).toString() !== expected.accountId || own(metadata.tag()).asU32() !== 0xfee ||
        own(recipient.storage()).items().map(own).length || full.attachments().map(own).length) mismatch();
    const assets = own(full.assets());
    const [entry, extra] = assets.assets().map(own);
    if (!entry || extra || entry.kind() !== 'fungible') mismatch();
    const asset = own(entry.asFungible());
    if (own(asset.faucetId()).toString() !== expected.feeFaucetId || asset.amount() <= 0n) mismatch();
    feeAsset = asset;
  }
  if (expected.outputId && !foundPayment) mismatch();
  return { input, feeAsset };
}

/** Match all signed notes and net vault movements, including the kernel fee. */
export function reviewFungibleEffects(summary: TransactionSummary, expected: {
  accountId: string; feeFaucetId: string; inputId?: string; outputId?: string;
  inclusion?: { block: number; index: number };
  changes: readonly (readonly [string, bigint])[];
}): bigint {
  return withNoteHandles(own => {
    const fee = reviewNotes(summary, expected, own).feeAsset?.amount() ?? 0n;
    const vault = own(own(summary.accountDelta()).vault());
    const added = vault.addedFungibleAssets().map(own);
    const removed = vault.removedFungibleAssets().map(own);
    // The pinned ABI counts NFT changes but only enumerates fungible changes.
    if (Number(vault.numAssets()) !== added.length + removed.length) mismatch();
    const remaining = new Map(expected.changes);
    if (remaining.size !== expected.changes.length) mismatch();
    remaining.set(expected.feeFaucetId, (remaining.get(expected.feeFaucetId) ?? 0n) - fee);
    for (const [changes, sign] of [[added, 1n], [removed, -1n]] as const) {
      for (const asset of changes) {
        const id = own(asset.faucetId()).toString();
        if (remaining.get(id) !== sign * asset.amount()) mismatch();
        remaining.delete(id);
      }
    }
    if ([...remaining.values()].some(value => value !== 0n)) mismatch();
    return fee;
  });
}

/** Verify the private claim's sole NFA credit and the complete native fee debit before approval. */
export function reviewNonFungibleClaimEffects(summary: TransactionSummary, expected: {
  accountId: string; feeFaucetId: string; inputId: string; inclusion: { block: number; index: number };
  asset: Readonly<{ issuerId: string; vaultKey: string; value: string }>;
}): bigint {
  return withNoteHandles(own => {
    const { input, feeAsset } = reviewNotes(summary, { ...expected, outputId: undefined }, own);
    if (!input || !expected.inclusion) mismatch();
    const note = own(input.note());
    const metadata = own(note.metadata());
    const owner = own(AccountId.fromHex(expected.accountId));
    if (metadata.noteType() !== NoteType.Private ||
        own(metadata.tag()).asU32() !== own(NoteTag.withAccountTarget(owner)).asU32() ||
        note.attachments().map(own).length) mismatch();

    const [entry, extra] = own(note.assets()).assets().map(own);
    if (!entry || extra || entry.kind() !== 'nonFungible') mismatch();
    const asset = own(entry.asNonFungible());
    const issuer = own(asset.faucetId()).toString();
    const key = own(asset.vaultKey()), value = own(asset.intoWord());
    if (issuer !== expected.asset.issuerId || key.toHex() !== expected.asset.vaultKey || value.toHex() !== expected.asset.value) mismatch();

    // Protocol 0.17.1 AccountVaultDelta writes two u16 LE counts and their full Asset records.
    // Each v1 ID encodes composition and issuer. An NFA also encodes its two-limb class.
    // Both records end with the full value Word. The web ABI cannot enumerate NFA vault deltas.
    const credit = [1, 0, ...hex.decode(issuer.slice(2)), ...key.serialize().subarray(0, 16), ...value.serialize()];
    const debit = feeAsset ? [1, 1, ...hex.decode(expected.feeFaucetId.slice(2)), ...own(feeAsset.intoWord()).serialize()] : [];
    const expectedVault = Uint8Array.of(1, 0, ...credit, feeAsset ? 1 : 0, 0, ...debit);
    const delta = own(summary.accountDelta());
    if (own(delta.id()).toString() !== expected.accountId) mismatch();
    const actual = own(delta.vault()).serialize();
    if (actual.length !== expectedVault.length || !expectedVault.every((byte, i) => byte === actual[i])) mismatch();
    return feeAsset?.amount() ?? 0n;
  });
}
