import type { OperationHandle, OperationUpdate } from '../index.ts';
import { whileActive } from '../lifetime.ts';
import { ApprovalPublicationError, PrivateClaimUnavailableError, SpendingSignatureRejectedError } from '../miden/errors.ts';
import { matchesRecordScope } from '../miden/deployment.ts';
import { matchesDeployment } from '../miden/operation-recovery/deployment.ts';
import { isIncludedReceipt } from '../miden/operation-recovery/handle.ts';
import { withHostDecision } from './decision.ts';
import { keepsReservation, privateRecipientScope, type PrivateSendPermission, type privateDelivery } from './delivery.ts';
import {
  checkJournalConnection, UnavailableReservation, type PaymentDecision, type PaymentJournal, type PaymentRequestKey, type SavedPayment,
} from './journal.ts';
import type { Approval, CheckoutReview, CheckoutSession, Confirm } from './permissions.ts';
import { PaymentHostError, sessionScope, type PaymentRequestStatus } from './protocol.ts';

export const privateIntents = { privateSwapFill: 'swap:private', privateP2idClaim: 'claim:p2id:private' } as const;
const digest = /^[0-9a-f]{64}$/;
const unknown = { status: 'unknown' } as const;
type Order = { key: PaymentRequestKey; fingerprint: string };

export async function reservation(journal: PaymentJournal, order: Order, expected: OperationHandle, signal: AbortSignal) {
  const saved = await journal.get(order.key);
  signal.throwIfAborted();
  const operation = saved?.operation && Object.freeze({ ...saved.operation });
  if (saved?.fingerprint !== order.fingerprint || saved.denied || !operation || !keepsReservation(expected, operation)) {
    throw new PaymentHostError('unavailable');
  }
  return operation;
}

// Keep the strongest verified checkpoint across wallet callbacks, including a lost response.
function checkoutCheckpoint(journal: PaymentJournal, order: Order, initial: OperationHandle, verifyFile?: OperationUpdate) {
  let operation = Object.freeze({ ...initial });
  const verify: OperationUpdate = async (handle, signal) => {
    const next = Object.freeze({ ...handle });
    if (verifyFile) await verifyFile(next, signal);
    checkJournalConnection(journal, next);
    const saved = await reservation(journal, order, next, signal);
    if (!keepsReservation(operation, saved) || next.txId !== saved.txId || next.txExpiresAt !== saved.txExpiresAt) {
      throw new PaymentHostError('unavailable');
    }
    operation = saved;
  };
  return { verify, get operation() { return operation; } };
}

type OrderContext = {
  session: Pick<CheckoutSession, 'network' | 'genesisCommitment' | 'id' | 'getOperationStatus' | 'authorize' | 'resumeSignedApproval'>;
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
  const recovering = new Map<string, number>();
  const scope = sessionScope(session);
  const accountId = session.id;
  const keyFor = (requestId: string): PaymentRequestKey => Object.freeze({ origin, ...scope, accountId, requestId });

  async function statusOf(operation: OperationHandle): Promise<PaymentRequestStatus> {
    check();
    const state = await session.getOperationStatus(operation);
    check();
    if (state.status !== 'confirmed') return { status: state.status };
    if (!matchesRecordScope(state.receipt, scope.network) || state.receipt.proposalId !== operation.proposalId) return unknown;
    if (!isIncludedReceipt(operation, state.receipt)) return { status: 'confirmed' };
    return { status: 'included', txId: state.receipt.txId, block: state.receipt.block };
  }

  async function reconcile(order: Order, saved: OperationHandle): Promise<{ operation: OperationHandle; state: PaymentRequestStatus }> {
    const operation = Object.freeze({ ...saved });
    if (!matchesDeployment(operation, scope.network) || operation.accountId !== order.key.accountId ||
        (operation.txId === undefined) !== (operation.txExpiresAt === undefined)) throw new PaymentHostError('unavailable');
    const state = await statusOf(operation);
    const current = await reservation(journal, order, operation, signal);
    check();
    // Another tab can add the transaction during lookup. Read that checkpoint once before reporting a terminal result.
    if (operation.txId === undefined && current.txId !== undefined) return reconcile(order, current);
    return { operation, state };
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
    if (!send || !features.includes('privateP2idSend')) return readStatus(key, features);
    // A profile without a journal can learn of an earlier payment during this read. Keep
    // the same invoice out of review until all its outstanding outbox lookups settle.
    recovering.set(requestId, (recovering.get(requestId) ?? 0) + 1);
    try { return await readStatus(key, features); }
    finally {
      const remaining = recovering.get(requestId)! - 1;
      if (remaining) recovering.set(requestId, remaining);
      else recovering.delete(requestId);
    }
  }

  async function readStatus(key: PaymentRequestKey, features: readonly string[]): Promise<PaymentRequestStatus> {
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
    const row = { ...saved, operation: saved.operation && { ...saved.operation } };
    if (!await visible(key, row.fingerprint, features)) return unknown;
    return existingStatus(key, row);
  }

  // Both entry paths have already matched the grant or the exact terms of this order.
  async function existingStatus(key: PaymentRequestKey, row: SavedPayment): Promise<PaymentRequestStatus> {
    check();
    const { fingerprint, denied, operation } = row;
    delivery.checkOrder(key, fingerprint, row);
    if (denied) return { status: 'denied' };
    if (!operation) return unknown;
    const order = { key, fingerprint };
    const { state, operation: checked } = await reconcile(order, operation);
    delivery.checkOrder(key, fingerprint, { fingerprint, operation: checked }, state);
    if (state.status === 'confirmed' && fingerprint.startsWith('privateP2idSend:')) {
      const funded = await delivery.existing(key, fingerprint, checked);
      check();
      if (funded?.status === 'included') return funded;
    }
    return state;
  }

  function place(order: Order, review: () => Promise<PaymentRequestStatus>): Promise<PaymentRequestStatus> {
    check();
    if (delivery.reviewing() || recovering.has(order.key.requestId)) throw new PaymentHostError('busy');
    if (active) {
      if (active.order.key.requestId !== order.key.requestId) throw new PaymentHostError('busy');
      if (active.order.fingerprint !== order.fingerprint) throw new PaymentHostError('conflict');
      return active.result;
    }
    const start = async () => {
      const prior = await journal.get(order.key);
      check();
      if (!prior) {
        delivery.checkOrder(order.key, order.fingerprint);
        return review();
      }
      if (prior.fingerprint !== order.fingerprint) throw new PaymentHostError('conflict');
      return existingStatus(order.key, prior);
    };
    const result = start().finally(() => { active = undefined; });
    active = { order, result };
    return result;
  }

  async function record(order: Order, decision: PaymentDecision): Promise<PaymentRequestStatus | undefined> {
    check();
    delivery.checkOrder(order.key, order.fingerprint);
    const reserved = await journal.decide(order.key, order.fingerprint, decision);
    check();
    delivery.checkOrder(order.key, order.fingerprint);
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

  async function savedStatus(order: Order, review: CheckoutReview, expected: OperationHandle, error?: unknown): Promise<PaymentRequestStatus> {
    const held = await reservation(journal, order, expected, signal);
    if (review.kind !== 'claim' || !(error instanceof PrivateClaimUnavailableError) || error.noteId !== review.noteId) {
      return existingStatus(order.key, { fingerprint: order.fingerprint, operation: held });
    }
    const { operation, state } = await reconcile(order, held);
    check();
    if (operation.txId !== undefined || state.status !== 'unknown') return state;
    throw new PaymentHostError('note_unavailable');
  }

  async function resume(order: Order, review: CheckoutReview, checkpoint: ReturnType<typeof checkoutCheckpoint>): Promise<PaymentRequestStatus> {
    const held = await reservation(journal, order, checkpoint.operation, signal);
    const { operation, state } = await reconcile(order, held);
    check();
    if (operation.txId !== undefined || state.status !== 'unknown') return state;
    try { await session.resumeSignedApproval!(review.id, signal, undefined, checkpoint.verify); }
    catch (error) { check(); return savedStatus(order, review, checkpoint.operation, error); }
    return savedStatus(order, review, checkpoint.operation);
  }

  async function approve<R extends CheckoutReview>(order: Order, review: R, confirm: Confirm<Approval<R>>,
    retry?: Confirm<Approval<R>>, verifyFile?: OperationUpdate): Promise<PaymentRequestStatus> {
    if (review.operation.accountId !== accountId || !matchesDeployment(review.operation, scope.network) ||
        review.operation.proposalId !== review.id || typeof review.fee !== 'bigint' || review.fee < 0n) throw new PaymentHostError('invalid_request');
    const approval = Object.freeze({ ...scope, origin, requestId: order.key.requestId, review });
    // Keep the financial approval and any recovery of its signature in the same turn.
    return withHostDecision(sessionLifetime, signal, async () => {
      const chosen = await whileActive(signal, () => confirm(approval, signal));
      check();
      if (chosen !== true) return deny(order);
      const prior = await record(order, { operation: review.operation });
      if (prior) return prior;
      check();
      const checkpoint = checkoutCheckpoint(journal, order, review.operation, verifyFile);
      try { await session.authorize(review.id, signal, undefined, checkpoint.verify); }
      catch (error) {
        check();
        if (checkpoint.operation.txId !== undefined) return savedStatus(order, review, checkpoint.operation, error);
        if (error instanceof SpendingSignatureRejectedError && error.proposalId === review.id &&
            await journal.denyUnsigned?.(order.key, order.fingerprint, review.operation, signal)) {
          check();
          return { status: 'denied' };
        }
        if (error instanceof ApprovalPublicationError && error.proposalId === review.id && retry && session.resumeSignedApproval) {
          const chosen = await whileActive(signal, () => retry(approval, signal));
          check();
          if (chosen === true) return resume(order, review, checkpoint);
        }
        return savedStatus(order, review, checkpoint.operation, error);
      }
      check();
      return savedStatus(order, review, checkpoint.operation);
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
