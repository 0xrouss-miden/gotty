import { connectMiden, fromEip1193, fromTypedDataSigner, type MidenSession } from '@gotty/miden';
import { attachPaymentFrame, connectPaymentHost, createPaymentJournal, type PaymentApproval, type RequestedPayment,
  type PrivateSwapFillPermission } from '@gotty/miden/dapp';
import type { Address, EIP1193Provider, TypedDataDefinition } from 'viem';

export function shareCheckout(frame: HTMLIFrameElement, session: MidenSession, signal: AbortSignal,
  reviewRequest: (request: RequestedPayment, signal: AbortSignal) => Promise<boolean>,
  confirmPayment: (payment: PaymentApproval, signal: AbortSignal) => Promise<boolean>,
  confirmApprovalRetry: (payment: PaymentApproval, signal: AbortSignal) => Promise<boolean>, privateSwapFill?: PrivateSwapFillPermission) {
  return attachPaymentFrame({ frame, expectedOrigin: 'https://checkout.example', session, journal: createPaymentJournal(), signal,
    reviewRequest, confirmPayment, confirmApprovalRetry, privateSwapFill });
}

export async function fillFromMarketplace(hostOrigin: string, signal: AbortSignal, id: string, transaction: unknown) {
  const connection = await connectPaymentHost({ hostOrigin, signal, requiredFeatures: ['privateSwapFill'] });
  return connection.requestSwapFill(id, transaction);
}

// Typecheck an installed browser app without importing the WASM client or any wallet connector.
export async function connectExisting(
  address: Address, provider: EIP1193Provider, sign: (data: TypedDataDefinition) => Promise<string>,
  signal: AbortSignal, recipient: string, faucetId: string,
) {
  const withProvider = fromEip1193({ address, provider });
  const withSigner = fromTypedDataSigner({ address, signTypedData: sign });
  const session = await connectMiden({ wallet: withProvider, signal, noteFaucets: [faucetId] });
  const state = await session.refresh();
  const balance: bigint = state.balance;
  const review = await session.prepareSend({
    to: recipient, faucetId, amount: 1n, visibility: 'private',
    confirmDisclosure: () => false,
    saveNoteFile: async () => { throw new Error('Storage unavailable'); },
  });
  const status = await session.getOperationStatus(review.operation);
  session.cancelReview(review.id);
  const note = state.fungibleNotes?.[0];
  if (note) await session.prepareClaim(note.id, { faucetId: note.faucetId });
  return { withSigner, balance, status, faucetId: review.faucetId, feeFaucetId: review.feeFaucetId };
}
