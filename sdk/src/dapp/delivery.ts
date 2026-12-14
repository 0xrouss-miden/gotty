import { sameReviewedOperation } from '../miden/operation-recovery/handle.ts';
import type { MidenSession, OperationHandle, ProvingMode, PrivateNoteDisclosure, Review } from '../index.ts';
import { withHostDecision } from './decision.ts';
import { privatePaymentDigest } from './delivery-digest.ts';
import type { PaymentJournal, PaymentRequestKey } from './journal.ts';
import { copySavedPrivatePayment, sameDeliveryKey, samePrivatePayment, type PrivatePaymentOutbox, type SavedPrivatePayment } from './outbox.ts';
import { requestFingerprint } from './payment.ts';
import { PaymentHostError, type PaymentRequestStatus } from './protocol.ts';

export type PrivateSendReview = Extract<Review, { kind: 'send'; visibility: 'private' }>;
export type PrivateSendApproval = Readonly<{ origin: string; requestId: string; review: PrivateSendReview }>;
export type RequestedSendDisclosure<Mode extends ProvingMode = 'remote'> = Readonly<{ origin: string; requestId: string; disclosure: PrivateNoteDisclosure<Mode> }>;
export type RequestedPrivateDelivery = Readonly<{
  origin: string; requestId: string; senderId: string; recipientId: string; faucetId: string; amount: bigint;
  noteId: string; txId: string; block: number;
}>;
type Confirm<T> = (request: T, signal: AbortSignal) => boolean | Promise<boolean>;
export type PrivateSendPermission<Mode extends ProvingMode = 'remote'> = {
  /** Recipient chosen by the wallet host for this merchant origin. */
  recipientId: string;
  outbox: PrivatePaymentOutbox;
  confirmDisclosure: Confirm<RequestedSendDisclosure<Mode>>;
  confirmPayment: Confirm<PrivateSendApproval>;
  confirmDelivery: Confirm<RequestedPrivateDelivery>;
  confirmApprovalRetry?: Confirm<PrivateSendApproval>;
};

export async function privateRecipientScope(key: PaymentRequestKey, recipient: string): Promise<string> {
  const { accountId } = await import('../miden/address.ts');
  return 'privateP2idSend:' + await requestFingerprint(['miden:checkout:private-recipient', key.origin, key.network,
    key.accountId, key.requestId, accountId(recipient)]) + ':';
}

export async function privateSendFingerprint(key: PaymentRequestKey, recipientId: string, faucetId: string, amount: bigint): Promise<string> {
  return await privateRecipientScope(key, recipientId) + await requestFingerprint(['miden:testnet:p2id:private', recipientId, faucetId, amount.toString()]);
}

/** Match both file formats locally before saving or releasing a note. */
export async function checkPrivatePayment(payment: SavedPrivatePayment, key: PaymentRequestKey, recipient: string): Promise<void> {
  const { file, operation } = payment;
  const { accountId } = await import('../miden/address.ts');
  if (!sameDeliveryKey(key, payment.key) || operation.accountId !== key.accountId || operation.network !== key.network ||
      file.senderId !== key.accountId || file.proposalId !== operation.proposalId || file.recipientId !== accountId(recipient) ||
      payment.fingerprint !== await privateSendFingerprint(key, file.recipientId, file.faucetId, file.amount)) {
    throw new PaymentHostError('unavailable');
  }
  const { readPrivateSendFile } = await import('../miden/operation-recovery/private-receipt.ts');
  const terms = readPrivateSendFile(file, operation);
  if (terms.noteId !== file.noteId || terms.faucetId !== file.faucetId) throw new PaymentHostError('unavailable');
}

type DeliverySession = Pick<MidenSession, 'id' | 'signal'> & Partial<Pick<MidenSession, 'getPrivateSendReceipt'>>;
const unavailable = { state: 'unavailable' } as const;
const awaiting = { state: 'awaiting-funding' } as const;
type FileReply = typeof unavailable | typeof awaiting | { state: 'ready'; noteId: string; noteBytes: string };
type FundingSource = { saved: SavedPrivatePayment; operation: OperationHandle };

function fundingHandle(saved: OperationHandle, journal?: OperationHandle): OperationHandle {
  for (const handle of [saved, journal]) {
    if (handle && (handle.txId === undefined) !== (handle.txExpiresAt === undefined)) throw new PaymentHostError('unavailable');
  }
  if (journal && (!sameReviewedOperation(saved, journal) || (saved.txId !== undefined && journal.txId !== undefined &&
      (saved.txId !== journal.txId || saved.txExpiresAt !== journal.txExpiresAt)))) throw new PaymentHostError('unavailable');
  return { ...(journal?.txId === undefined ? saved : journal) };
}

function matchesFunding(handle: OperationHandle, txId: string, block: number): boolean {
  return (handle.txId === undefined || handle.txId === txId) && block >= handle.scanFrom &&
    (handle.txExpiresAt === undefined || block <= handle.txExpiresAt) &&
    (handle.approvalExpiresAt === undefined || block <= handle.approvalExpiresAt);
}

export function privateDelivery(permission: Pick<PrivateSendPermission, 'recipientId' | 'outbox' | 'confirmDelivery'> | undefined, session: DeliverySession, journal: PaymentJournal,
  signal: AbortSignal, check: () => void) {
  const sessionLifetime = session.signal;
  // Only an explicit release of the original file on this grant can be acknowledged.
  const released = new Map<string, { noteId: string; digest: string; proposalId: string; txId: string; block: number }>();
  let reading: { id: string; result: Promise<FileReply> } | undefined;

  async function original(key: PaymentRequestKey, purchase?: string): Promise<FundingSource | undefined> {
    check();
    if (!permission || !session.getPrivateSendReceipt) throw new PaymentHostError('unsupported_feature');
    const saved = await permission.outbox.get(key);
    check();
    if (!saved) return;
    if (purchase !== undefined && saved.fingerprint !== purchase) throw new PaymentHostError('conflict');
    const scope = await privateRecipientScope(key, permission.recipientId);
    check();
    if (typeof saved.fingerprint !== 'string' || !saved.fingerprint.startsWith(scope)) return;
    if (!(saved.file?.bytes instanceof Uint8Array) || saved.file.bytes.length > 64 * 1024) throw new PaymentHostError('unavailable');
    const payment = copySavedPrivatePayment(saved);
    await checkPrivatePayment(payment, key, permission.recipientId);
    check();
    const reservation = await journal.get(key);
    check();
    // A user-restored or shared outbox can exist in a new profile with an empty local journal.
    if (reservation && (reservation.denied || reservation.fingerprint !== payment.fingerprint || !reservation.operation)) {
      throw new PaymentHostError('unavailable');
    }
    return { saved: payment, operation: fundingHandle(payment.operation, reservation?.operation) };
  }

  async function stillBound(key: PaymentRequestKey, source: FundingSource, txId: string, block: number) {
    const current = await original(key);
    check();
    return current && samePrivatePayment(source.saved, current.saved) && matchesFunding(current.operation, txId, block);
  }

  async function receipt(key: PaymentRequestKey, source: FundingSource) {
    check();
    const { saved, operation } = source;
    const proof = await session.getPrivateSendReceipt!({ operation: { ...operation }, file: copySavedPrivatePayment(saved).file, signal });
    check();
    if (!proof) return;
    const { noteId, txId, block } = proof;
    if (noteId !== saved.file.noteId || typeof txId !== 'string' || txId.length !== 66 || !/^0x[0-9a-f]{64}$/.test(txId) ||
        !Number.isSafeInteger(block) || block < 0 || block > 0xffffffff || !matchesFunding(operation, txId, block) ||
        !await stillBound(key, source, txId, block)) throw new PaymentHostError('unavailable');
    check();
    return { noteId, txId, block };
  }

  async function getFile(key: PaymentRequestKey): Promise<FileReply> {
    const entry = await original(key);
    if (!entry || !permission) return unavailable;
    const { file, operation } = entry.saved;
    const funded = await receipt(key, entry);
    if (!funded) return awaiting;
    check();
    const request = Object.freeze({ origin: key.origin, requestId: key.requestId, senderId: file.senderId,
      recipientId: file.recipientId, faucetId: file.faucetId, amount: file.amount, ...funded });
    const allowed = await withHostDecision(sessionLifetime, signal, () => permission.confirmDelivery(request, signal));
    if (allowed !== true) throw new PaymentHostError('denied');
    const digest = await privatePaymentDigest(file.bytes);
    if (!await stillBound(key, entry, funded.txId, funded.block)) return unavailable;
    check();
    released.set(key.requestId, { ...funded, digest, proposalId: operation.proposalId });
    return { state: 'ready', noteId: file.noteId, noteBytes: btoa(Array.from(file.bytes, byte => String.fromCharCode(byte)).join('')) };
  }

  return {
    reviewing: () => !!reading,
    async existing(key: PaymentRequestKey, fingerprint?: string): Promise<PaymentRequestStatus | undefined> {
      const saved = await original(key, fingerprint);
      if (!saved) return;
      const funded = await receipt(key, saved);
      return funded ? { status: 'included', txId: funded.txId, block: funded.block } : { status: 'unknown' };
    },
    file(key: PaymentRequestKey) {
      if (reading) {
        if (reading.id !== key.requestId) throw new PaymentHostError('busy');
        return reading.result;
      }
      const result = getFile(key).finally(() => { reading = undefined; });
      reading = { id: key.requestId, result };
      return result;
    },
    async acknowledge(key: PaymentRequestKey, noteId: string, digest: string) {
      const issued = released.get(key.requestId);
      if (!permission || !issued || issued.noteId !== noteId || issued.digest !== digest) return unavailable;
      const entry = await original(key);
      if (!entry || entry.saved.file.noteId !== noteId || entry.operation.proposalId !== issued.proposalId ||
          !matchesFunding(entry.operation, issued.txId, issued.block) || await privatePaymentDigest(entry.saved.file.bytes) !== digest) return unavailable;
      check();
      await permission.outbox.acknowledge(entry.saved, signal);
      check();
      return { state: 'acknowledged' } as const;
    },
  };
}
