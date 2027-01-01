import { checkMidenNetwork, getMidenAsset, inspectGuardianSwitch, midenMainnet, parseAmount,
  type GuardianIdentity, type GuardianRegistration, type GuardianSwitchOptions, type NetworkScope,
  connectMiden, fromEip1193, fromTypedDataSigner, InsufficientBalanceError, type ConnectMidenOptions, type EvmWallet,
  type MidenSession, type ProvingMode } from '@gotty/miden';
import { attachPaymentFrame, connectPaymentHost, createPaymentJournal, type PaymentApproval, type RequestedPayment,
  type PrivateSwapFillPermission } from '@gotty/miden/dapp';
import { isIncludedReceipt, parseOperationHandle, type IncludedReceipt, type OperationHandle } from '@gotty/miden/operations';
import type { Address, EIP1193Provider, TypedDataDefinition } from 'viem';

export function shareCheckout(frame: HTMLIFrameElement, session: MidenSession, signal: AbortSignal,
  reviewRequest: (request: RequestedPayment, signal: AbortSignal) => Promise<boolean>,
  confirmPayment: (payment: PaymentApproval, signal: AbortSignal) => Promise<boolean>,
  confirmApprovalRetry: (payment: PaymentApproval, signal: AbortSignal) => Promise<boolean>, privateSwapFill?: PrivateSwapFillPermission) {
  return attachPaymentFrame({ frame, expectedOrigin: 'https://checkout.example', session, journal: createPaymentJournal(), signal,
    reviewRequest, confirmPayment, confirmApprovalRetry, ...(privateSwapFill && { privateSwapFill }) });
}

export async function fillFromMarketplace(hostOrigin: string, signal: AbortSignal, id: string, transaction: unknown) {
  const connection = await connectPaymentHost({ hostOrigin, signal, requiredFeatures: ['privateSwapFill'] });
  return connection.requestSwapFill(id, transaction);
}

export function explainShortfall(error: unknown) {
  const reason: 'asset' | 'fee' | undefined = error instanceof InsufficientBalanceError ? error.reason : undefined;
  return reason;
}

// Typecheck an installed browser app without importing the WASM client or any wallet connector.
export async function connectExisting(
  address: Address, provider: EIP1193Provider, sign: (data: TypedDataDefinition) => Promise<string>,
  signal: AbortSignal, recipient: string, faucetId: string,
) {
  const withProvider = fromEip1193({ address, provider });
  const withSigner = fromTypedDataSigner({ address, signTypedData: sign });
  const session = await connectMiden({ wallet: withProvider, signal, noteFaucets: [faucetId],
    onProgress(stage) {
      stage.toUpperCase();
      // @ts-expect-error Progress stages are strings. Widening the callback argument to any must fail.
      stage.toFixed();
    },
  });
  const state = await session.refresh();
  const balance: bigint = state.balance;
  const review = await session.prepareSend({
    to: recipient, faucetId, amount: 1n, visibility: 'private',
    confirmDisclosure: info => new URL(info.prover.url).protocol === 'https:',
    saveNoteFile: async () => { throw new Error('Storage unavailable'); },
  });
  const status = await session.getOperationStatus(review.operation);
  if (review.kind === 'send' && review.visibility === 'private') {
    const { nonce } = review.operation;
    const file = await session.getPrivateNoteFile({ nonce, noteId: review.noteId, signal });
    if (file) await session.getPrivateSendReceipt({ operation: review.operation, file });
    // @ts-expect-error The file is null until Guardian confirms the payment.
    void file.bytes;
    const delivered: boolean = await session.deliverPrivateNote({ nonce, noteId: review.noteId, signal });
    const claimed: boolean = await session.isPrivateNoteClaimed({ nonce, noteId: review.noteId, signal });
    void [delivered, claimed];
  }
  session.cancelReview(review.id);
  await session.prepareSend({ to: recipient, amount: 1n, visibility: 'private', confirmDisclosure: () => false });
  const note = state.fungibleNotes?.[0];
  if (note) await session.prepareClaim(note.id, { faucetId: note.faucetId });
  return { withSigner, balance, status, faucetId: review.faucetId, feeFaucetId: review.feeFaucetId };
}

export async function connectWithProving(wallet: EvmWallet, signal: AbortSignal, proving: ProvingMode, frame: HTMLIFrameElement) {
  const options: ConnectMidenOptions = { wallet, signal };
  const legacy: MidenSession = await connectMiden(options);
  const localOptions: ConnectMidenOptions<'local'> = { ...options, proving: 'local' };
  const local = await connectMiden(localOptions);
  const selected: 'local' = local.proving;
  await local.prepareClaim('', { confirmDisclosure(info) {
    const mode: 'local' = info.prover.mode;
    // @ts-expect-error Local proofs have no remote URL.
    void info.prover.url;
    return mode === selected;
  } });
  const session = await connectMiden({ ...options, proving });
  // @ts-expect-error A session which might prove locally cannot promise a remote URL to its consumer.
  const remoteOnly: MidenSession = session;
  void remoteOnly;
  const checkout = { frame, expectedOrigin: 'https://checkout.example', session, signal, journal: createPaymentJournal(),
    reviewRequest: () => false, confirmPayment: () => false };
  const remotePermission: PrivateSwapFillPermission = {
    confirmSwapFill: () => false, confirmDisclosure: ({ disclosure }) => new URL(disclosure.prover.url).protocol === 'https:',
  };
  // @ts-expect-error A mixed-policy checkout cannot grant a callback that requires a remote URL.
  attachPaymentFrame({ ...checkout, privateSwapFill: remotePermission });
  return [legacy, attachPaymentFrame({ ...checkout,
    privateSwapFill: { confirmSwapFill: () => false, confirmDisclosure({ disclosure }) {
      // @ts-expect-error A mixed-policy disclosure needs narrowing before reading its endpoint.
      void disclosure.prover.url;
      return disclosure.prover.mode === 'local' || new URL(disclosure.prover.url).protocol === 'https:';
    } },
  })] as const;
}

// A legacy checkpoint still compiles without a genesis field. A Mainnet checkpoint always requires one.
export function readCheckpoint(value: unknown, legacy: Extract<OperationHandle, { version: 1 }>, scope: NetworkScope,
  receipt: IncludedReceipt) {
  const operation = parseOperationHandle(value, legacy.accountId, scope.network);
  const old: OperationHandle = { version: 1, network: 'testnet', accountId: legacy.accountId, nonce: legacy.nonce,
    guardianCommitment: legacy.guardianCommitment, proposalId: legacy.proposalId, scanFrom: legacy.scanFrom };
  // @ts-expect-error Mainnet checkpoints cannot use the legacy deployment shape.
  const unbound: OperationHandle = { version: 2, network: 'mainnet', accountId: old.accountId, nonce: old.nonce, guardianCommitment: old.guardianCommitment, proposalId: old.proposalId, scanFrom: old.scanFrom };
  void unbound;
  return isIncludedReceipt(operation, receipt) ? receipt.block : undefined;
}

export async function inspectMainnet(signal: AbortSignal) {
  const profile = await checkMidenNetwork(midenMainnet, signal);
  const asset = getMidenAsset(profile.network, profile.tokenId);
  if (!asset) throw new Error('Unlisted issuer.');
  return parseAmount('1.2', asset.decimals);
}

export async function switchAndRecover(wallet: EvmWallet, signal: AbortSignal, target: GuardianIdentity,
  confirmSwitch: GuardianSwitchOptions<'local'>['confirmSwitch'], saveCheckpoint: GuardianSwitchOptions['saveCheckpoint'],
  readLatest: () => Promise<Uint8Array>, confirmRegistration: (request: GuardianRegistration, signal: AbortSignal) => Promise<boolean>) {
  const session = await connectMiden({ wallet, signal, network: midenMainnet, proving: 'local' });
  try {
    const submitted = await session.switchGuardian({ target, signal, saveCheckpoint, confirmSwitch });
    const checkpoint = await readLatest();
    const network = { ...midenMainnet, ...target };
    const status = await inspectGuardianSwitch({ network, checkpoint, signal });
    if (status.status !== 'included' || status.txId !== submitted.txId) return status;
    const restored = await connectMiden({ wallet, signal, network, proving: 'local', accountId: session.id,
      recoverGuardianSwitch: { checkpoint, confirmRegistration } });
    try { return await restored.refresh(); }
    finally { await restored.close(); }
  } finally { await session.close(); }
}
