import { sameReviewedOperation } from '../miden/operation-recovery/handle.ts';
import { accountIdHex } from './account-id.ts';
import type { MidenSession, OperationHandle, OperationUpdate, ProvingMode, PrivateClaimDisclosure, PrivateClaimReview,
  PrivateNoteDisclosure, Review, SwapAsset, SwapFillDisclosure, SwapFillReview } from '../index.ts';
import { whileActive } from '../lifetime.ts';
import { withHostDecision } from './decision.ts';
import { ApprovalPublicationError, PilotError, PrivateClaimUnavailableError } from '../miden/errors.ts';
import { UnavailableReservation, type PaymentDecision, type PaymentJournal, type PaymentRequestKey, type SavedPayment } from './journal.ts';
import { checkPrivatePayment, privateDelivery, privateRecipientScope, privateSendFingerprint, type PrivateSendPermission, type PrivateSendReview } from './delivery.ts';
import { copySavedPrivatePayment, samePrivatePayment, type SavedPrivatePayment } from './outbox.ts';
import { paymentFingerprint, readDappPayment, readDappPrivatePayment, requestFingerprint } from './payment.ts';
import { isWordId, PaymentHostError, type PaymentRequestStatus, type PublicOutputResult } from './protocol.ts';
import { copyPrivateConsume } from './swap.ts';

type CheckoutSession<Mode extends ProvingMode = 'remote'> = Pick<MidenSession<Mode>, 'address' | 'id' | 'tokenId' | 'signal' | 'prepareSend' | 'cancelReview' | 'authorize' | 'getOperationStatus'>
  & Partial<Pick<MidenSession<Mode>, 'proving' | 'resumeSignedApproval' | 'prepareSwapFill' | 'preparePrivateClaim' | 'getPrivateSendReceipt' | 'getPublicPaymentOutput'>>;
type PublicReview = Extract<Review, { kind: 'send'; visibility: 'public' }>;
type CheckoutReview = PublicReview | SwapFillReview | PrivateClaimReview | PrivateSendReview;
type Approval<R extends CheckoutReview> = Readonly<{ origin: string; requestId: string; review: R }>;
type Confirm<T> = (request: T, signal: AbortSignal) => boolean | Promise<boolean>;
export type PaymentApproval = Approval<PublicReview>;
export type RequestedPayment = Readonly<{ origin: string; requestId: string; sender: string; recipient: string; faucetId: string; amount: bigint }>;
export type SwapFillApproval = Approval<SwapFillReview>;
export type RequestedSwapDisclosure<Mode extends ProvingMode = 'remote'> = Readonly<{ origin: string; requestId: string; disclosure: SwapFillDisclosure<Mode> }>;
export type PrivateSwapFillPermission<Mode extends ProvingMode = 'remote'> = {
  confirmDisclosure: Confirm<RequestedSwapDisclosure<Mode>>;
  confirmSwapFill: Confirm<SwapFillApproval>;
  confirmApprovalRetry?: Confirm<SwapFillApproval>;
};
export type PrivateClaimApproval = Approval<PrivateClaimReview>;
export type RequestedClaimDisclosure<Mode extends ProvingMode = 'remote'> = Readonly<{ origin: string; requestId: string; disclosure: PrivateClaimDisclosure<Mode> }>;
export type PrivateClaimPermission<Mode extends ProvingMode = 'remote'> = {
  confirmDisclosure: Confirm<RequestedClaimDisclosure<Mode>>;
  confirmClaim: Confirm<PrivateClaimApproval>;
  confirmApprovalRetry?: Confirm<PrivateClaimApproval>;
};
export type CheckoutOptions<Mode extends ProvingMode = 'remote'> = {
  session: CheckoutSession<Mode>;
  journal: PaymentJournal;
  reviewRequest: Confirm<RequestedPayment>;
  confirmPayment: Confirm<PaymentApproval>;
  /** Ask the host user whether to reconcile an approval already signed in this session. */
  confirmApprovalRetry?: Confirm<PaymentApproval>;
  /** Allow this frame to read the verified public output of its own saved checkout payments. */
  publicPaymentOutput?: boolean;
  privateSwapFill?: PrivateSwapFillPermission<Mode>;
  privateP2idClaim?: PrivateClaimPermission<Mode>;
  privateP2idSend?: PrivateSendPermission<Mode>;
};

const privateIntents = { privateSwapFill: 'miden:testnet:swap:private', privateP2idClaim: 'miden:testnet:claim:p2id:private' } as const;
const digest = /^[0-9a-f]{64}$/;
const unknown = { status: 'unknown' } as const;
type Order = { key: PaymentRequestKey; fingerprint: string };
const invalid = () => new PaymentHostError('invalid_request');
const sameAsset = (a: SwapAsset, b: SwapAsset) => a.amount === b.amount && a.faucetId === b.faucetId;

async function reservation(journal: PaymentJournal, order: Order, expected: OperationHandle, signal: AbortSignal) {
  const saved = await journal.get(order.key);
  signal.throwIfAborted();
  if (saved?.fingerprint !== order.fingerprint || saved.denied || !saved.operation || !sameReviewedOperation(saved.operation, expected)) {
    throw new PaymentHostError('unavailable');
  }
  return saved.operation;
}

function verifyCheckout(journal: PaymentJournal, order: Order): OperationUpdate {
  return async (handle, signal) => {
    const saved = await reservation(journal, order, handle, signal);
    if (handle.txId !== saved.txId || handle.txExpiresAt !== saved.txExpiresAt) throw new PaymentHostError('unavailable');
  };
}

/** Storage and authorization for the orders placed under one host grant. */
export function checkoutOrders<Mode extends ProvingMode>(options: CheckoutOptions<Mode>, origin: string, signal: AbortSignal, check: () => void) {
  const { session, journal, reviewRequest, confirmPayment, confirmApprovalRetry } = options;
  const sessionLifetime = session.signal;
  const outputReader = options.publicPaymentOutput === true && typeof session.getPublicPaymentOutput === 'function'
    ? session.getPublicPaymentOutput.bind(session) : undefined;
  const swap = options.privateSwapFill && Object.freeze({ ...options.privateSwapFill });
  const claim = options.privateP2idClaim && Object.freeze({ ...options.privateP2idClaim });
  const config = options.privateP2idSend;
  const outbox = config?.outbox;
  const send = config && typeof outbox?.save === 'function' && typeof outbox.get === 'function' && typeof outbox.acknowledge === 'function'
    ? Object.freeze({ ...config, outbox: { save: outbox.save.bind(outbox), get: outbox.get.bind(outbox), acknowledge: outbox.acknowledge.bind(outbox) } })
    : undefined;
  const delivery = privateDelivery(send, session, journal, signal, check);
  let active: { order: Order; result: Promise<PaymentRequestStatus> } | undefined;
  const keyFor = (requestId: string): PaymentRequestKey => ({ origin, network: 'testnet', accountId: session.id, requestId });

  async function statusOf(saved?: SavedPayment): Promise<PaymentRequestStatus> {
    check();
    if (saved?.denied) return { status: 'denied' };
    if (!saved?.operation) return unknown;
    const state = await session.getOperationStatus(saved.operation);
    check();
    if (state.status !== 'confirmed') return { status: state.status };
    const { proposalId, txId, block } = state.receipt;
    if (proposalId !== saved.operation.proposalId) return unknown;
    return txId && saved.operation.txId === txId && block !== undefined ? { status: 'included', txId, block } : { status: 'confirmed' };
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
      return statusOf(prior);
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
    return statusOf(winner);
  }

  async function deny(order: Order): Promise<PaymentRequestStatus> {
    return await record(order, { denied: true }) ?? { status: 'denied' };
  }

  async function rejectInvalidClaim(order: Order): Promise<PaymentRequestStatus> {
    const winner = await record(order, { denied: true });
    if (winner) return winner;
    throw invalid();
  }

  async function savedStatus(order: Order): Promise<PaymentRequestStatus> {
    const saved = await journal.get(order.key);
    check();
    return saved?.fingerprint === order.fingerprint ? statusOf(saved) : unknown;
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
        review.operation.proposalId !== review.id || typeof review.fee !== 'bigint' || review.fee < 0n) throw invalid();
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

  async function publicOrder(requestId: string, transaction: unknown, checkActive = check) {
    const intent = readDappPayment(transaction, session);
    if (!intent) throw invalid();
    const { accountId } = await import('../miden/address.ts');
    checkActive();
    try { intent.to = accountId(intent.to); intent.faucetId = accountId(intent.faucetId); }
    catch { throw invalid(); }
    const fingerprint = await paymentFingerprint(intent);
    checkActive();
    return { intent, accountId, order: { key: keyFor(requestId), fingerprint } };
  }

  async function requestPayment(requestId: string, transaction: unknown) {
    const { intent, order, accountId } = await publicOrder(requestId, transaction);
    return place(order, async () => {
      const inspect = await withHostDecision(sessionLifetime, signal, () => reviewRequest(Object.freeze({ origin, requestId, sender: session.id,
        recipient: intent.to, faucetId: intent.faucetId, amount: intent.amount }), signal));
      check();
      if (inspect !== true) return deny(order);
      const prepared = await session.prepareSend({ ...intent, reusePendingProposal: false });
      const review = Object.freeze({ ...prepared, operation: Object.freeze({ ...prepared.operation }) });
      try {
        check();
        if (review.kind !== 'send' || review.visibility !== 'public' || review.amount !== intent.amount) throw invalid();
        try {
          if (accountId(review.recipient) !== intent.to || accountId(review.faucetId) !== intent.faucetId ||
              accountId(review.feeFaucetId) !== accountId(session.tokenId)) throw invalid();
        } catch { throw invalid(); }
        return await approve(order, review, confirmPayment, confirmApprovalRetry);
      } finally { session.cancelReview(review.id); }
    });
  }

  async function getPublicPaymentOutput(requestId: string, txId: string, transaction: unknown, readSignal: AbortSignal, checkRead: () => void): Promise<PublicOutputResult> {
    if (!outputReader) throw new PaymentHostError('unsupported_feature');
    checkRead();
    const { intent, order } = await publicOrder(requestId, transaction, checkRead);
    async function readReservation() {
      checkRead();
      const row = await journal.get(order.key).catch(error => {
        if (error instanceof UnavailableReservation) return undefined;
        throw error;
      });
      checkRead();
      const op = row?.operation;
      if (!op || row.denied || row.fingerprint !== order.fingerprint || op.version !== 1 || op.network !== order.key.network ||
          op.accountId !== order.key.accountId || op.txId !== txId || op.txExpiresAt === undefined ||
          !Number.isInteger(op.txExpiresAt) || op.txExpiresAt < op.scanFrom || op.txExpiresAt > 0xffffffff) return;
      return Object.freeze({ ...op, txExpiresAt: op.txExpiresAt });
    }

    const operation = await readReservation();
    checkRead();
    if (!operation) return null;
    const output = await outputReader({ operation, txId, recipientId: intent.to, faucetId: intent.faucetId, amount: intent.amount, signal: readSignal });
    checkRead();
    if (output === null) return null;
    const { txId: verifiedId, block, noteId, bytes } = output;
    if (verifiedId !== txId || !isWordId(noteId) || !Number.isInteger(block) || block < operation.scanFrom || block > operation.txExpiresAt ||
        !(bytes instanceof Uint8Array) || bytes.length < 1 || bytes.length > 64 * 1024) throw new PaymentHostError('unavailable');
    const noteBytes = btoa(Array.from(new Uint8Array(bytes), byte => String.fromCharCode(byte)).join(''));
    // Another tab can replace or delete the original reservation while Guardian and the node are being read.
    const current = await readReservation();
    if (!current || !sameReviewedOperation(operation, current) || current.txExpiresAt !== operation.txExpiresAt) return null;
    return { txId, block, noteId, noteBytes };
  }

  function supportsSwap(): boolean {
    return typeof session.prepareSwapFill === 'function' && typeof swap?.confirmDisclosure === 'function' &&
      typeof swap.confirmSwapFill === 'function';
  }

  function supportsPrivateClaim(): boolean {
    return typeof session.preparePrivateClaim === 'function' && typeof claim?.confirmDisclosure === 'function' &&
      typeof claim.confirmClaim === 'function';
  }

  function supportsPrivateSend(): boolean {
    return typeof session.getPrivateSendReceipt === 'function' && typeof send?.recipientId === 'string' &&
      typeof send.confirmDisclosure === 'function' && typeof send.confirmPayment === 'function' && typeof send.confirmDelivery === 'function';
  }

  function matchesPrivateRecipient(expected: string): boolean {
    if (!send) return false;
    try { return accountIdHex(send.recipientId) === expected; } catch { return false; }
  }

  async function privateOrder(requestId: string, feature: keyof typeof privateIntents, transaction: unknown) {
    const payload = copyPrivateConsume(transaction)?.payload;
    if (!payload) throw invalid();
    const { accountId } = await import('../miden/address.ts');
    check();
    const { faucetId, amount, noteId, noteBytes } = payload;
    let issuer = faucetId, invalidIssuer = false;
    try { issuer = accountId(faucetId); }
    catch (error) {
      if (!(error instanceof PilotError)) throw error;
      if (feature !== 'privateP2idClaim') throw invalid();
      invalidIssuer = true;
    }
    const identity = [privateIntents[feature], noteId, issuer, String(amount), noteBytes];
    if (invalidIssuer) identity.unshift('invalid-faucet');
    const fingerprint = feature + ':' + await requestFingerprint(identity);
    return { order: { key: keyFor(requestId), fingerprint }, issuer, invalidIssuer, amount: BigInt(amount), noteId, noteBytes, accountId };
  }

  function disclosure<T>(requestId: string, ask: Confirm<{ origin: string; requestId: string; disclosure: T }>, matches: (info: T) => boolean) {
    let asked = false, allowed: boolean | undefined;
    return {
      get allowed() { return allowed; },
      async confirm(info: T, preparation: AbortSignal) {
        check();
        if (asked || !matches(info)) throw invalid();
        asked = true;
        const lifetime = AbortSignal.any([preparation, signal]);
        allowed = (await withHostDecision(sessionLifetime, lifetime, () => ask(Object.freeze({ origin, requestId, disclosure: info }), lifetime))) === true;
        return allowed;
      },
    };
  }

  async function requestSwapFill(requestId: string, transaction: unknown) {
    if (!swap || !supportsSwap()) throw new PaymentHostError('unsupported_feature');
    const { order, issuer, amount, noteId, noteBytes, accountId } = await privateOrder(requestId, 'privateSwapFill', transaction);
    return place(order, async () => {
      const { inspectCheckoutSwap } = await import('../miden/swaps/checkout.ts');
      check();
      const bytes = Uint8Array.from(atob(noteBytes), c => c.charCodeAt(0));
      let terms: ReturnType<typeof inspectCheckoutSwap>;
      try { terms = inspectCheckoutSwap(bytes, noteId, session.id); } catch { throw invalid(); }
      if (!sameAsset(terms.receive, { faucetId: issuer, amount })) throw invalid();
      const consent = disclosure(requestId, swap.confirmDisclosure, info => info.action === 'swap-fill' && info.noteId === noteId &&
        info.accountId === session.id && sameAsset(terms.pay, info.pay) && sameAsset(terms.receive, info.receive));
      let prepared: SwapFillReview;
      try {
        prepared = await session.prepareSwapFill!({ noteId, noteBytes: bytes, signal, reusePendingProposal: false,
          confirmDisclosure: consent.confirm });
      } catch (error) {
        check();
        if (consent.allowed === false) return deny(order);
        throw error;
      }
      const review = Object.freeze({ ...prepared, pay: Object.freeze({ ...prepared.pay }), receive: Object.freeze({ ...prepared.receive }),
        operation: Object.freeze({ ...prepared.operation }) });
      try {
        check();
        if (consent.allowed === false) return await deny(order);
        if (consent.allowed !== true || review.kind !== 'swap-fill' || review.noteId !== noteId || review.paybackVisibility !== 'private' ||
            !sameAsset(terms.pay, review.pay) || !sameAsset(terms.receive, review.receive) ||
            !terms.verifyReturn(review.makerId, review.paybackNoteId)) throw invalid();
        try { if (accountId(review.feeFaucetId) !== accountId(session.tokenId)) throw invalid(); }
        catch { throw invalid(); }
        return await approve(order, review, swap.confirmSwapFill, swap.confirmApprovalRetry);
      } finally { session.cancelReview(review.id); }
    });
  }

  async function requestPrivateClaim(requestId: string, transaction: unknown) {
    if (!claim || !supportsPrivateClaim()) throw new PaymentHostError('unsupported_feature');
    const { order, issuer, invalidIssuer, amount, noteId, noteBytes, accountId } = await privateOrder(requestId, 'privateP2idClaim', transaction);
    return place(order, async () => {
      if (invalidIssuer) return rejectInvalidClaim(order);
      const { InvalidPrivatePaymentInput, inspectPrivateClaim, matchesExpectedClaimSender } = await import('../miden/notes/private.ts');
      check();
      const bytes = Uint8Array.from(atob(noteBytes), c => c.charCodeAt(0));
      let terms: ReturnType<typeof inspectPrivateClaim>;
      try { terms = inspectPrivateClaim(bytes, noteId, session.id, issuer, amount); }
      catch (error) {
        if (error instanceof InvalidPrivatePaymentInput) return rejectInvalidClaim(order);
        throw error;
      }
      const consent = disclosure(requestId, claim.confirmDisclosure, info => info.action === 'claim' && info.noteId === noteId &&
        info.accountId === session.id && info.recipientId === session.id && info.faucetId === issuer && info.amount === amount &&
        info.guardian.receives === 'full-input-note' && info.rpc.noteLookup === 'input-note-id');
      let prepared: PrivateClaimReview;
      try {
        prepared = await session.preparePrivateClaim!({ noteBytes: bytes.slice(), noteId, faucetId: issuer, amount, signal,
          reusePendingProposal: false, confirmDisclosure: consent.confirm });
      } catch (error) {
        check();
        if (consent.allowed === false) return deny(order);
        if (consent.allowed === true && error instanceof PrivateClaimUnavailableError && error.noteId === noteId) {
          throw new PaymentHostError('note_unavailable');
        }
        throw error;
      }
      const review = Object.freeze({ ...prepared, operation: Object.freeze({ ...prepared.operation }) });
      try {
        check();
        if (consent.allowed === false) return await deny(order);
        if (consent.allowed !== true || review.kind !== 'claim' || review.visibility !== 'private' || review.noteId !== noteId ||
            review.amount !== amount || review.faucetId !== issuer || review.recipientId !== session.id) throw invalid();
        try {
          if (accountId(review.senderId) !== review.senderId || accountId(review.feeFaucetId) !== accountId(session.tokenId)) throw invalid();
          const creatorMatches = terms.senderId !== undefined ? review.senderId === terms.senderId :
            matchesExpectedClaimSender(bytes, noteId, session.id, review.senderId);
          if (!creatorMatches) throw invalid();
        } catch { throw invalid(); }
        return await approve(order, review, claim.confirmClaim, claim.confirmApprovalRetry);
      } finally { session.cancelReview(review.id); }
    });
  }

  async function requestPrivatePayment(requestId: string, transaction: unknown) {
    if (!send || !supportsPrivateSend()) throw new PaymentHostError('unsupported_feature');
    const intent = readDappPrivatePayment(transaction, session);
    if (!intent) throw invalid();
    const { accountId } = await import('../miden/address.ts');
    let recipient: string, issuer: string;
    try {
      recipient = accountId(intent.to);
      issuer = accountId(intent.faucetId);
      if (recipient !== accountId(send.recipientId) || recipient === session.id) throw invalid();
    } catch { throw invalid(); }
    const amount = intent.amount;
    const key = keyFor(requestId);
    const order = { key, fingerprint: await privateSendFingerprint(key, recipient, issuer, amount) };
    return place(order, async () => {
      const previous = await delivery.existing(key, order.fingerprint);
      check();
      if (previous) return previous;
      const consent = disclosure<PrivateNoteDisclosure<Mode>>(requestId, send.confirmDisclosure, info =>
        info.action === 'send' && info.accountId === session.id && info.recipientId === recipient && info.faucetId === issuer &&
        info.amount === amount && info.guardian.receives === 'payment-details-and-salt' && info.rpc.noteLookup === 'output-note-id');
      let review: PrivateSendReview | undefined, saved: SavedPrivatePayment | undefined;
      const verifyFile: OperationUpdate = async (_handle, lifetime) => {
        const current = await send.outbox.get(key);
        lifetime.throwIfAborted();
        if (!saved || !current || !samePrivatePayment(saved, current)) throw new PaymentHostError('unavailable');
      };
      let prepared: Review;
      try {
        prepared = await session.prepareSend({ to: recipient, faucetId: issuer, amount, visibility: 'private', signal,
          reusePendingProposal: false, confirmDisclosure: consent.confirm, async saveNoteFile(file, lifetime) {
            const granted = AbortSignal.any([signal, lifetime]);
            granted.throwIfAborted();
            if (!review || file.noteId !== review.noteId || file.proposalId !== review.id || file.senderId !== session.id ||
                file.recipientId !== recipient || file.faucetId !== issuer || file.amount !== amount ||
                !(file.bytes instanceof Uint8Array) || file.bytes.length > 64 * 1024) throw invalid();
            const entry = copySavedPrivatePayment({ key, fingerprint: order.fingerprint, operation: review.operation, file });
            await checkPrivatePayment(entry, key, recipient);
            await reservation(journal, order, review.operation, granted);
            await send.outbox.save(copySavedPrivatePayment(entry), granted);
            saved = entry;
            await verifyFile(review.operation, granted);
          } });
      } catch (error) {
        check();
        if (consent.allowed === false) return deny(order);
        throw error;
      }
      try {
        check();
        if (consent.allowed === false) return await deny(order);
        if (consent.allowed !== true || prepared.kind !== 'send' || prepared.visibility !== 'private' ||
            prepared.amount !== amount || !/^0x[0-9a-f]{64}$/.test(prepared.noteId)) throw invalid();
        review = Object.freeze({ ...prepared, operation: Object.freeze({ ...prepared.operation }) });
        try {
          if (accountId(review.recipient) !== recipient || accountId(review.faucetId) !== issuer ||
              accountId(review.feeFaucetId) !== accountId(session.tokenId)) throw invalid();
        } catch { throw invalid(); }
        return await approve(order, review, send.confirmPayment, send.confirmApprovalRetry, verifyFile);
      } finally { session.cancelReview(prepared.id); }
    });
  }

  return { getStatus, requestPayment, requestSwapFill, requestPrivateClaim, requestPrivatePayment, getPublicPaymentOutput,
    supportsSwap, supportsPrivateClaim, supportsPrivateSend, matchesPrivateRecipient, supportsPublicPaymentOutput: () => !!outputReader,
    getPrivatePaymentFile(requestId: string) {
      if (active) throw new PaymentHostError('busy');
      return delivery.file(keyFor(requestId));
    },
    acknowledgePrivatePayment: (requestId: string, noteId: string, digest: string) => delivery.acknowledge(keyFor(requestId), noteId, digest),
  };
}
