import { matchesRecordScope, networkScope, type NetworkScope } from '../miden/deployment.ts';
import { matchesDeployment } from '../miden/operation-recovery/deployment.ts';
import { inOperationWindow, sameReviewedOperation } from '../miden/operation-recovery/handle.ts';
import type { MidenSession, OperationHandle, ProvingMode, PrivateNoteDisclosure, Review } from '../index.ts';
import { withHostDecision } from './decision.ts';
import { privatePaymentDigest } from './delivery-digest.ts';
import type { PaymentJournal, PaymentRequestKey, SavedPayment } from './journal.ts';
import { copySavedPrivatePayment, sameDeliveryKey, sameOutboxOperation, samePrivatePayment, type PrivatePaymentOutbox, type SavedPrivatePayment } from './outbox.ts';
import { intentDomain, requestFingerprint } from './payment.ts';
import { PaymentHostError, type PaymentRequestStatus } from './protocol.ts';

export type PrivateSendReview = Extract<Review, { kind: 'send'; visibility: 'private' }>;
export type PrivateSendApproval = NetworkScope & Readonly<{ origin: string; requestId: string; review: PrivateSendReview }>;
export type RequestedSendDisclosure<Mode extends ProvingMode = 'remote'> = NetworkScope & Readonly<{ origin: string; requestId: string; disclosure: PrivateNoteDisclosure<Mode> }>;
export type RequestedPrivateDelivery = NetworkScope & Readonly<{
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
  return 'privateP2idSend:' + await requestFingerprint(['miden:checkout:private-recipient', key.origin, key.network, ...(key.genesisCommitment ? [key.genesisCommitment] : []),
    key.accountId, key.requestId, accountId(recipient, key.network)]) + ':';
}

export async function privateSendFingerprint(key: PaymentRequestKey, recipientId: string, faucetId: string, amount: bigint): Promise<string> {
  return await privateRecipientScope(key, recipientId) + await requestFingerprint([intentDomain(key.network, 'p2id:private'), recipientId, faucetId, amount.toString()]);
}

/** Match both file formats locally before saving or releasing a note. */
export async function checkPrivatePayment(payment: SavedPrivatePayment, key: PaymentRequestKey, recipient: string): Promise<void> {
  const { file, operation } = payment;
  const { accountId } = await import('../miden/address.ts');
  if (!sameDeliveryKey(key, payment.key) || operation.accountId !== key.accountId || !matchesDeployment(operation, key.network) ||
      file.senderId !== key.accountId || file.proposalId !== operation.proposalId || file.recipientId !== accountId(recipient, key.network) ||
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
type FundingSource = { saved: SavedPrivatePayment; operation: OperationHandle; reservation?: OperationHandle };
type ObservedPayment = {
  fingerprint: string; noteId: string; digest: string; operation: OperationHandle; reservation?: OperationHandle;
  funding?: { txId: string; block: number };
};

// A restored profile can start without a journal. Once observed, its reservation can only gain the transaction.
export function keepsReservation(previous?: OperationHandle, current?: OperationHandle): boolean {
  if (!previous) return true;
  return !!current && sameReviewedOperation(previous, current) &&
    (current.txId === undefined) === (current.txExpiresAt === undefined) &&
    (previous.txId === undefined || (previous.txId === current.txId && previous.txExpiresAt === current.txExpiresAt));
}

function fundingHandle(saved: OperationHandle, journal?: OperationHandle): OperationHandle {
  for (const handle of [saved, journal]) {
    if (handle && (handle.txId === undefined) !== (handle.txExpiresAt === undefined)) throw new PaymentHostError('unavailable');
  }
  if (journal && (!sameReviewedOperation(saved, journal) || (saved.txId !== undefined && journal.txId !== undefined &&
      (saved.txId !== journal.txId || saved.txExpiresAt !== journal.txExpiresAt)))) throw new PaymentHostError('unavailable');
  return { ...(journal?.txId === undefined ? saved : journal) };
}

function matchesFunding(handle: OperationHandle, txId: string, block: number): boolean {
  return (handle.txId === undefined || handle.txId === txId) && inOperationWindow(handle, block);
}

export function privateDelivery(permission: Pick<PrivateSendPermission, 'recipientId' | 'outbox' | 'confirmDelivery'> | undefined, session: DeliverySession, journal: PaymentJournal,
  signal: AbortSignal, check: () => void) {
  const sessionLifetime = session.signal;
  // A shared outbox can be the only evidence of a payment, even before delivery is authorized.
  const observed = new Map<string, ObservedPayment>();
  const interrupted = new Set<string>();
  const released = new Map<string, { noteId: string; digest: string; txId: string; block: number }>();
  let reading: { id: string; result: Promise<FileReply> } | undefined;

  async function readReservation(key: PaymentRequestKey, fingerprint: string | undefined) {
    check();
    const row = await journal.get(key);
    check();
    // A user-restored or shared outbox can exist in a new profile with an empty local journal.
    if (!row) return;
    if (row.denied || row.fingerprint !== fingerprint || !row.operation) throw new PaymentHostError('unavailable');
    return { ...row.operation };
  }

  async function original(key: PaymentRequestKey, purchase?: string): Promise<FundingSource | undefined> {
    try {
      const source = await readOriginal(key, purchase);
      interrupted.delete(key.requestId);
      return source;
    } catch (error) {
      interrupted.add(key.requestId);
      throw error;
    }
  }

  async function readOriginal(key: PaymentRequestKey, purchase?: string): Promise<FundingSource | undefined> {
    check();
    if (!permission || !session.getPrivateSendReceipt) throw new PaymentHostError('unsupported_feature');
    const saved = await permission.outbox.get(key);
    check();
    if (!saved) return;
    if (!(saved.file?.bytes instanceof Uint8Array) || saved.file.bytes.length > 64 * 1024) throw new PaymentHostError('unavailable');
    const payment = copySavedPrivatePayment(saved);
    if (purchase !== undefined && payment.fingerprint !== purchase) throw new PaymentHostError('conflict');
    const scope = await privateRecipientScope(key, permission.recipientId);
    check();
    if (typeof payment.fingerprint !== 'string' || !payment.fingerprint.startsWith(scope)) return;
    await checkPrivatePayment(payment, key, permission.recipientId);
    check();
    const digest = await privatePaymentDigest(payment.file.bytes);
    const checkpoint = await readReservation(key, payment.fingerprint);
    const operation = fundingHandle(payment.operation, checkpoint);
    const prior = observed.get(key.requestId);
    if (prior) {
      if (payment.file.noteId !== prior.noteId || digest !== prior.digest ||
          !sameOutboxOperation(payment.operation, prior.operation) || !keepsReservation(prior.reservation, checkpoint) ||
          (prior.funding && !matchesFunding(operation, prior.funding.txId, prior.funding.block))) return;
      prior.reservation = checkpoint;
    } else {
      observed.set(key.requestId, { fingerprint: payment.fingerprint, noteId: payment.file.noteId, digest,
        operation: payment.operation, reservation: checkpoint });
    }
    return { saved: payment, operation, reservation: checkpoint };
  }

  async function stillBound(key: PaymentRequestKey, source: FundingSource) {
    const current = await original(key);
    check();
    if (!current || !samePrivatePayment(source.saved, current.saved) ||
        !keepsReservation(source.reservation, current.reservation)) return;
    return current;
  }

  async function receipt(key: PaymentRequestKey, source: FundingSource) {
    check();
    const { saved, operation } = source;
    const proof = await session.getPrivateSendReceipt!({ operation: { ...operation }, file: copySavedPrivatePayment(saved).file, signal });
    check();
    if (proof && !matchesRecordScope(proof, key.network)) throw new PaymentHostError('unavailable');
    const funded = proof && { noteId: proof.noteId, txId: proof.txId, block: proof.block };
    const current = await stillBound(key, source);
    if (!current) throw new PaymentHostError('unavailable');
    if (!funded) return { funded, current };
    const { noteId, txId, block } = funded;
    const prior = observed.get(key.requestId)!;
    if (noteId !== saved.file.noteId || typeof txId !== 'string' || txId.length !== 66 || !/^0x[0-9a-f]{64}$/.test(txId) ||
        (prior.funding && (prior.funding.txId !== txId || prior.funding.block !== block)) ||
        !Number.isSafeInteger(block) || block < 0 || block > 0xffffffff || !matchesFunding(operation, txId, block) ||
        !matchesFunding(current.operation, txId, block)) throw new PaymentHostError('unavailable');
    check();
    prior.funding = { txId, block };
    return { funded, current };
  }

  async function getFile(key: PaymentRequestKey): Promise<FileReply> {
    const entry = await original(key);
    if (!entry || !permission) return unavailable;
    const { file } = entry.saved;
    const { funded, current } = await receipt(key, entry);
    if (!funded) return awaiting;
    check();
    const request = Object.freeze({ ...networkScope(key.network), origin: key.origin, requestId: key.requestId, senderId: file.senderId,
      recipientId: file.recipientId, faucetId: file.faucetId, amount: file.amount, ...funded });
    const allowed = await withHostDecision(sessionLifetime, signal, () => permission.confirmDelivery(request, signal));
    if (allowed !== true) throw new PaymentHostError('denied');
    const latest = await stillBound(key, current);
    if (!latest || !matchesFunding(latest.operation, funded.txId, funded.block)) return unavailable;
    check();
    released.set(key.requestId, { ...funded, digest: observed.get(key.requestId)!.digest });
    return { state: 'ready', noteId: file.noteId, noteBytes: btoa(Array.from(file.bytes, byte => String.fromCharCode(byte)).join('')) };
  }

  return {
    reviewing: () => !!reading,
    observedPayment: (requestId: string) => observed.has(requestId),
    // Every payment type shares one invoice namespace, even on a profile restored without a journal.
    checkOrder(key: PaymentRequestKey, fingerprint: string, row?: SavedPayment, state?: PaymentRequestStatus) {
      const prior = observed.get(key.requestId);
      if (!prior) {
        // A failed read is not an empty outbox. Private sends recheck it before review.
        // Other purchases must wait for an explicit lookup, without reading private data.
        if (!row && interrupted.has(key.requestId) && !fingerprint.startsWith('privateP2idSend:')) {
          throw new PaymentHostError('unavailable');
        }
        return;
      }
      if (fingerprint !== prior.fingerprint) throw new PaymentHostError('conflict');
      if (!row) return;
      if (row.denied && !prior.funding && !prior.operation.txId && !prior.reservation?.txId) return;
      if (!row.operation || row.denied || !keepsReservation(prior.reservation, row.operation)) throw new PaymentHostError('unavailable');
      const operation = fundingHandle(prior.operation, row.operation);
      if (prior.funding && (!matchesFunding(operation, prior.funding.txId, prior.funding.block) ||
          (state?.status === 'included' && (state.txId !== prior.funding.txId || state.block !== prior.funding.block)))) {
        throw new PaymentHostError('unavailable');
      }
      prior.reservation = { ...row.operation };
      if (state?.status === 'included') prior.funding = { txId: state.txId, block: state.block };
    },
    async existing(key: PaymentRequestKey, fingerprint?: string, expected?: OperationHandle): Promise<PaymentRequestStatus | undefined> {
      const saved = await original(key, fingerprint);
      if (!saved && observed.has(key.requestId)) throw new PaymentHostError('unavailable');
      if (saved && !keepsReservation(expected, saved.reservation)) throw new PaymentHostError('unavailable');
      const result = saved && await receipt(key, saved);
      const funded = result?.funded;
      if (expected) {
        // Even a missing file or receipt must leave the last observed checkout checkpoint intact.
        const latest = await readReservation(key, fingerprint);
        const prior = observed.get(key.requestId);
        if (!latest || !keepsReservation(result?.current.reservation ?? expected, latest) ||
            !keepsReservation(prior?.reservation, latest) ||
            (prior?.funding && !matchesFunding(latest, prior.funding.txId, prior.funding.block))) throw new PaymentHostError('unavailable');
        if (prior) prior.reservation = latest;
      }
      if (!saved) return;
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
      if (!entry) return unavailable;
      const latest = await stillBound(key, entry);
      if (!latest || issued !== released.get(key.requestId) ||
          !matchesFunding(latest.operation, issued.txId, issued.block)) return unavailable;
      check();
      await permission.outbox.acknowledge(latest.saved, signal);
      check();
      return { state: 'acknowledged' } as const;
    },
  };
}
