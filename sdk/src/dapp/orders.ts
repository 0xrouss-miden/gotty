import type { OperationHandle, OperationUpdate } from '../index.ts';
import { whileActive } from '../lifetime.ts';
import { ApprovalPublicationError, PrivateClaimUnavailableError, SpendingSignatureRejectedError } from '../miden/errors.ts';
import { isIncludedReceipt, sameReviewedOperation } from '../miden/operation-recovery/handle.ts';
import { withHostDecision } from './decision.ts';
import { privateRecipientScope, type PrivateSendPermission, type privateDelivery } from './delivery.ts';
import {
  checkJournalConnection, UnavailableReservation, type PaymentDecision, type PaymentJournal, type PaymentRequestKey, type SavedPayment,
} from './journal.ts';
import type { Approval, CheckoutReview, CheckoutSession, Confirm } from './permissions.ts';
import { PaymentHostError, type PaymentRequestStatus } from './protocol.ts';

export const privateIntents = { privateSwapFill: 'miden:testnet:swap:private', privateP2idClaim: 'miden:testnet:claim:p2id:private' } as const;
const digest = /^[0-9a-f]{64}$/;
const unknown = { status: 'unknown' } as const;
type Order = { key: PaymentRequestKey; fingerprint: string };

export async function reservation(journal: PaymentJournal, order: Order, expected: OperationHandle, signal: AbortSignal) {
  const saved = await journal.get(order.key);
  signal.throwIfAborted();
  if (saved?.fingerprint !== order.fingerprint || saved.denied || !saved.operation || !sameReviewedOperation(saved.operation, expected)) {
    throw new PaymentHostError('unavailable');
  }
  return saved.operation;
}

function verifyCheckout(journal: PaymentJournal, order: Order): OperationUpdate {
  return async (handle, signal) => {
    checkJournalConnection(journal, handle.proposalId);
    const saved = await reservation(journal, order, handle, signal);
    if (handle.txId !== saved.txId || handle.txExpiresAt !== saved.txExpiresAt) throw new PaymentHostError('unavailable');
  };
}

type OrderContext = {
  session: Pick<CheckoutSession, 'id' | 'getOperationStatus' | 'authorize' | 'resumeSignedApproval'>;
  journal: PaymentJournal;
  origin: string;
  sessionLifetime: AbortSignal;
  signal: AbortSignal;
  check: () => void;
  send: Pick<PrivateSendPermission, 'recipientId'> | undefined;
  delivery: ReturnType<typeof privateDelivery>;
};

/** One active order per grant. Retries and delivery share the same journal and lifetime. */
export function createOrders(context: OrderContext) {
  const { session, journal, origin, sessionLifetime, signal, check, send, delivery } = context;
  let active: { order: Order; result: Promise<PaymentRequestStatus> } | undefined;
  const keyFor = (requestId: string): PaymentRequestKey => ({ origin, network: 'testnet', accountId: session.id, requestId });

  async function statusOf(saved?: SavedPayment): Promise<PaymentRequestStatus> {
    check();
    if (saved?.denied) return { status: 'denied' };
    if (!saved?.operation) return unknown;
    const state = await session.getOperationStatus(saved.operation);
    check();
    if (state.status !== 'confirmed') return { status: state.status };
    if (state.receipt.proposalId !== saved.operation.proposalId) return unknown;
    if (!isIncludedReceipt(saved.operation, state.receipt)) return { status: 'confirmed' };
    return { status: 'included', txId: state.receipt.txId, block: state.receipt.block };
  }

  async function visible(key: PaymentRequestKey, fingerprint: string, features: readonly string[]) {
    if (typeof fingerprint !== 'string') return false;
    if (digest.test(fingerprint)) return true;
    if (fingerprint.startsWith('privateP2idSend:')) {
      if (!send || !features.includes('privateP2idSend')) return false;
      const scope = await privateRecipientScope(key, send.recipientId);
      check();
      return fingerprint.startsWith(scope) && digest.test(fingerprint.slice(scope.length));
    }
    const split = fingerprint.indexOf(':');
    const feature = fingerprint.slice(0, split);
    return split > 0 && Object.hasOwn(privateIntents, feature) && features.includes(feature) && digest.test(fingerprint.slice(split + 1));
  }

  async function getStatus(requestId: string, features: readonly string[]): Promise<PaymentRequestStatus> {
    const key = keyFor(requestId);
    if (active?.order.key.requestId === requestId) return await visible(key, active.order.fingerprint, features) ? { status: 'pending' } : unknown;
    let saved: SavedPayment | undefined;
    try { saved = await journal.get(key); }
    catch (error) {
      check();
      if (error instanceof UnavailableReservation && !await visible(key, error.fingerprint, features)) return unknown;
      throw error;
    }
    check();
    if (!saved) {
      if (!send || !features.includes('privateP2idSend')) return unknown;
      return await delivery.existing(key) ?? unknown;
    }
    if (!await visible(key, saved.fingerprint, features)) return unknown;
    return existingStatus(key, saved);
  }

  // Both entry paths have already matched the grant or the exact terms of this order.
  async function existingStatus(key: PaymentRequestKey, saved: SavedPayment) {
    const status = await statusOf(saved);
    if (status.status === 'confirmed' && saved.fingerprint.startsWith('privateP2idSend:')) {
      const funded = await delivery.existing(key, saved.fingerprint);
      if (funded?.status === 'included') return funded;
    }
    return status;
  }

  function place(order: Order, review: () => Promise<PaymentRequestStatus>): Promise<PaymentRequestStatus> {
    check();
    if (delivery.reviewing()) throw new PaymentHostError('busy');
    if (active) {
      if (active.order.key.requestId !== order.key.requestId) throw new PaymentHostError('busy');
      if (active.order.fingerprint !== order.fingerprint) throw new PaymentHostError('conflict');
      return active.result;
    }
    const start = async () => {
      const prior = await journal.get(order.key);
      check();
      if (!prior) return review();
      if (prior.fingerprint !== order.fingerprint) throw new PaymentHostError('conflict');
      return existingStatus(order.key, prior);
    };
    const result = start().finally(() => { active = undefined; });
    active = { order, result };
    return result;
  }

  async function record(order: Order, decision: PaymentDecision): Promise<PaymentRequestStatus | undefined> {
    check();
    const reserved = await journal.decide(order.key, order.fingerprint, decision);
    check();
    if (reserved) return;
    const winner = await journal.get(order.key);
    check();
    if (winner?.fingerprint !== order.fingerprint) throw new PaymentHostError('conflict');
    return existingStatus(order.key, winner);
  }

  async function deny(order: Order): Promise<PaymentRequestStatus> {
    return await record(order, { denied: true }) ?? { status: 'denied' };
  }

  async function rejectInvalidClaim(order: Order): Promise<PaymentRequestStatus> {
    const winner = await record(order, { denied: true });
    if (winner) return winner;
    throw new PaymentHostError('invalid_request');
  }

  async function savedStatus(order: Order): Promise<PaymentRequestStatus> {
    const saved = await journal.get(order.key);
    check();
    return saved?.fingerprint === order.fingerprint ? existingStatus(order.key, saved) : unknown;
  }

  async function afterInterruption(order: Order, review: CheckoutReview, error: unknown): Promise<PaymentRequestStatus> {
    if (review.kind !== 'claim' || !(error instanceof PrivateClaimUnavailableError) || error.noteId !== review.noteId) return savedStatus(order);
    const held = await reservation(journal, order, review.operation, signal);
    const state = await statusOf({ fingerprint: order.fingerprint, operation: held });
    check();
    if (held.txId || state.status !== 'unknown') return state;
    throw new PaymentHostError('note_unavailable');
  }

  async function resume(order: Order, review: CheckoutReview, verify: OperationUpdate): Promise<PaymentRequestStatus> {
    const held = await reservation(journal, order, review.operation, signal);
    const state = await statusOf({ fingerprint: order.fingerprint, operation: held });
    check();
    if (held.txId || state.status !== 'unknown') return state;
    // Account reconciliation can outlive the local order or another tab can have recorded its transaction.
    const latest = await reservation(journal, order, review.operation, signal);
    check();
    if (latest.txId) return statusOf({ fingerprint: order.fingerprint, operation: latest });
    try { await session.resumeSignedApproval!(review.id, signal, undefined, verify); }
    catch (error) { check(); return afterInterruption(order, review, error); }
    return savedStatus(order);
  }

  async function approve<R extends CheckoutReview>(order: Order, review: R, confirm: Confirm<Approval<R>>,
    retry?: Confirm<Approval<R>>, verifyFile?: OperationUpdate): Promise<PaymentRequestStatus> {
    if (review.operation.accountId !== session.id || review.operation.network !== 'testnet' ||
        review.operation.proposalId !== review.id || typeof review.fee !== 'bigint' || review.fee < 0n) throw new PaymentHostError('invalid_request');
    const approval = Object.freeze({ origin, requestId: order.key.requestId, review });
    // Keep the financial approval and any recovery of its signature in the same turn.
    return withHostDecision(sessionLifetime, signal, async () => {
      const chosen = await whileActive(signal, () => confirm(approval, signal));
      check();
      if (chosen !== true) return deny(order);
      const prior = await record(order, { operation: review.operation });
      if (prior) return prior;
      check();
      const verifyOrder = verifyCheckout(journal, order);
      const verify: OperationUpdate = verifyFile ? async (handle, lifetime) => {
        await verifyFile(handle, lifetime);
        await verifyOrder(handle, lifetime);
      } : verifyOrder;
      try { await session.authorize(review.id, signal, undefined, verify); }
      catch (error) {
        check();
        if (error instanceof SpendingSignatureRejectedError && error.proposalId === review.id &&
            await journal.denyUnsigned?.(order.key, order.fingerprint, review.operation, signal)) {
          check();
          return { status: 'denied' };
        }
        if (error instanceof ApprovalPublicationError && error.proposalId === review.id && retry && session.resumeSignedApproval) {
          const chosen = await whileActive(signal, () => retry(approval, signal));
          check();
          if (chosen === true) return resume(order, review, verify);
        }
        return afterInterruption(order, review, error);
      }
      check();
      return savedStatus(order);
    });
  }

  return {
    keyFor, place, deny, rejectInvalidClaim, approve, getStatus,
    getPrivatePaymentFile(requestId: string) {
      if (active) throw new PaymentHostError('busy');
      return delivery.file(keyFor(requestId));
    },
    acknowledgePrivatePayment: (requestId: string, noteId: string, digest: string) => delivery.acknowledge(keyFor(requestId), noteId, digest),
  };
}
