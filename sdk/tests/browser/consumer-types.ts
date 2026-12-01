import { connectMiden, fromEip1193, fromTypedDataSigner } from '@gotty/miden';
import type { Address, EIP1193Provider, TypedDataDefinition } from 'viem';

// Typecheck an installed browser app without importing the WASM client or any wallet connector.
export async function connectExisting(
  address: Address, provider: EIP1193Provider, sign: (data: TypedDataDefinition) => Promise<string>,
  signal: AbortSignal, recipient: string,
) {
  const withProvider = fromEip1193({ address, provider });
  const withSigner = fromTypedDataSigner({ address, signTypedData: sign });
  const session = await connectMiden({ wallet: withProvider, signal });
  const state = await session.refresh();
  const balance: bigint = state.balance;
  const review = await session.prepareSend({
    to: recipient, amount: 1n, visibility: 'private',
    confirmDisclosure: () => false,
    saveNoteFile: async () => { throw new Error('Storage unavailable'); },
  });
  const status = await session.getOperationStatus(review.operation);
  return { withSigner, balance, status };
}
