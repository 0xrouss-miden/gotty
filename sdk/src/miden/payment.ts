import { NoteType, type TransactionSummary } from '@miden-sdk/miden-sdk';
import { PilotError } from './errors.ts';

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

/** Match all signed notes and net vault movements, including the kernel fee. */
export function reviewFungibleEffects(summary: TransactionSummary, expected: {
  accountId: string; feeFaucetId: string; inputId?: string; outputId?: string;
  inclusion?: { block: number; index: number };
  changes: readonly (readonly [string, bigint])[];
}): bigint {
  const handles: { free(): void }[] = [];
  function own<T extends { free(): void }>(handle: T): T { handles.push(handle); return handle; }
  function ownAll<T extends { free(): void }>(values: T[]): T[] { handles.push(...values); return values; }
  try {
    const delta = own(summary.accountDelta());
    const inputs = own(summary.inputNotes());
    if (Number(inputs.numNotes()) !== (expected.inputId ? 1 : 0)) mismatch();
    if (expected.inputId) {
      const input = own(inputs.getNote(0));
      if (own(input.id()).toString() !== expected.inputId) mismatch();
      if (expected.inclusion) {
        const proof = input.proof();
        if (!proof) mismatch();
        const position = own(own(proof).location());
        if (position.blockNum() !== expected.inclusion.block || position.blockNoteTreeIndex() !== expected.inclusion.index) mismatch();
      }
    }

    let foundPayment = false;
    let fee = 0n;
    const outputs = own(summary.outputNotes());
    for (const output of ownAll(outputs.notes())) {
      if (expected.outputId && own(output.id()).toString() === expected.outputId) {
        if (foundPayment) mismatch();
        foundPayment = true;
        continue;
      }

      // Guardian's built-in builders produce a full public TX_FEE note when a fee is charged.
      const full = output.intoFull();
      if (!full || fee !== 0n) mismatch();
      own(full);
      const metadata = own(full.metadata());
      const recipient = own(full.recipient());
      const script = own(recipient.script());
      if (own(script.root()).toHex() !== TX_FEE_SCRIPT_ROOT || metadata.noteType() !== NoteType.Public ||
          own(metadata.sender()).toString() !== expected.accountId || own(metadata.tag()).asU32() !== 0xfee ||
          ownAll(own(recipient.storage()).items()).length || ownAll(full.attachments()).length) mismatch();
      const assets = own(full.assets());
      const [asset, extra] = ownAll(assets.fungibleAssets());
      if (!asset || extra || ownAll(assets.nonFungibleAssets()).length ||
          own(asset.faucetId()).toString() !== expected.feeFaucetId || asset.amount() <= 0n) mismatch();
      fee = asset.amount();
    }
    if (expected.outputId && !foundPayment) mismatch();

    const vault = own(delta.vault());
    const added = ownAll(vault.addedFungibleAssets());
    const removed = ownAll(vault.removedFungibleAssets());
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
  } finally {
    // Browser WASM owns each wrapper; the native Node bindings use garbage collection.
    for (const handle of handles.reverse()) handle.free?.();
  }
}
