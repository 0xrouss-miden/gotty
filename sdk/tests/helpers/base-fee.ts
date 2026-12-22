import { ChainAnchor, type MidenClient, type PreviewCustomOptions } from '@miden-sdk/miden-sdk';

/** MockChain charges nothing. Preview against a copy of its block with a base fee, so the real kernel withdraws one. */
export function previewWithBaseFee({ transactions }: MidenClient, baseFee: number) {
  const preview = transactions.preview.bind(transactions);
  return async (options: PreviewCustomOptions) => {
    const anchor = await transactions.captureAnchor(options.request);
    const bytes = Uint8Array.from(anchor.serialize());
    // The header stores its u32 base fee immediately before the protocol configuration commitment.
    const commitment = anchor.blockHeader().protocolConfigCommitment().serialize();
    const end = bytes.findIndex((_, start) => commitment.every((byte, i) => bytes[start + i] === byte));
    new DataView(bytes.buffer).setUint32(end - 4, baseFee, true);
    const charged = ChainAnchor.deserialize(bytes);
    if (charged.blockHeader().verificationBaseFee() !== baseFee) throw new Error('The block header has a different layout.');
    return preview({ ...options, anchor: charged });
  };
}
