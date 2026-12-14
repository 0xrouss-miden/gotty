import { FeltArray, Poseidon2, Word, type TransactionSummary } from '@miden-sdk/miden-sdk';
import { PilotError } from '../errors.ts';
import { matchesNoteFileEncoding } from '../notes/handles.ts';

/** Read the signed Miden 0.19 reference block, checking its commitment on both WASM and native bindings. */
export function signedSummaryAnchor(summary: TransactionSummary, bytes: Uint8Array = summary.serialize()) {
  const commitment = summary.blockCommitment();
  try {
    // Summary v1 ends with the height (u32 LE), commitment, kernel expiry delta (u16) and six user-param felts.
    const offset = bytes.length - (4 + 32 + 2 + 6 * 8);
    if (bytes[0] !== 1 || offset < 1 || !matchesNoteFileEncoding(commitment, bytes.subarray(offset + 4, offset + 36))) {
      throw new PilotError('The signed transaction has an unrecognized block anchor.');
    }
    return { block: new DataView(bytes.buffer, bytes.byteOffset + offset, 4).getUint32(0, true), commitment: commitment.toHex() };
  } finally { commitment.free?.(); }
}

/** Reconstruct Miden 0.19's TransactionId from the canonical account transition and signed note commitments. */
export function transactionIdFromDelta(
  nonce: number, prevCommitment: string, newCommitment: string, summary: Pick<TransactionSummary, 'inputNotes' | 'outputNotes'>,
): string {
  const inputs = summary.inputNotes();
  const outputs = summary.outputNotes();
  const words: Word[] = [];
  try {
    // The protocol uses the empty word for an account whose initial nonce is zero.
    words.push(nonce === 1 ? new Word(new BigUint64Array(4)) : Word.fromHex(prevCommitment));
    words.push(Word.fromHex(newCommitment), inputs.commitment(), outputs.commitment());
    // WASM takes ownership of the Felt wrappers and then of the FeltArray.
    const id = Poseidon2.hashElements(new FeltArray(words.flatMap(word => word.toFelts())));
    try { return id.toHex(); }
    finally { id.free?.(); }
  } finally {
    for (const word of words) word.free?.();
    inputs.free?.();
    outputs.free?.();
  }
}
