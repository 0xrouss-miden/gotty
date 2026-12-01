import { FeltArray, Poseidon2, Word, type TransactionSummary } from '@miden-sdk/miden-sdk';

/** Reconstruct Miden 0.17's TransactionId from the canonical account transition and signed note commitments. */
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
