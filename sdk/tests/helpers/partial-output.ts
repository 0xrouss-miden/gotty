import assert from 'node:assert/strict';
import { TransactionSummary, type Note } from '@miden-sdk/miden-sdk';

/** Miden's bindings read Partial outputs but cannot build them. Rewrite one full output with the protocol's encoding. */
export function withPartialOutput(summary: TransactionSummary, note: Note): TransactionSummary {
  const body = Buffer.from(summary.serialize()), full = Buffer.from(note.serialize()), at = body.indexOf(full);
  const metadataEnd = 1 + 1 + 15 + 4; // version, note type, sender ID, tag
  const assetsEnd = full.indexOf(note.script().serialize(), metadataEnd);
  assert.ok(at > 0 && body[at - 1] === 0 && assetsEnd > metadataEnd);
  const partial = TransactionSummary.deserialize(Buffer.concat([body.subarray(0, at - 1), Buffer.of(1), full.subarray(0, metadataEnd),
    note.recipient().digest().serialize(), full.subarray(metadataEnd, assetsEnd), Buffer.of(0), body.subarray(at + full.length)]));
  assert.equal(partial.toCommitment().toHex(), summary.toCommitment().toHex());
  const id = note.id().toString();
  assert.equal(partial.outputNotes().notes().find(output => output.id().toString() === id)!.intoFull(), undefined);
  return partial;
}
