import type {
  OperationUpdate, PrivateClaimReview, PrivateNoteDisclosure, ProvingMode, Review, SwapAsset, SwapFillReview,
} from '../index.ts';
import { matchesRecordScope, type NetworkScope, type SavedNetwork } from '../miden/deployment.ts';
import { matchesDeployment } from '../miden/operation-recovery/deployment.ts';
import { PilotError, PrivateClaimUnavailableError } from '../miden/errors.ts';
import { inOperationWindow, sameReviewedOperation } from '../miden/operation-recovery/handle.ts';
import { notify } from '../notifications.ts';
import { accountIdHex } from './account-id.ts';
import { withHostDecision } from './decision.ts';
import { checkPrivatePayment, privateDelivery, privateSendFingerprint, type PrivateSendReview } from './delivery.ts';
import { UnavailableReservation } from './journal.ts';
import { createOrders, privateIntents, reservation } from './orders.ts';
import { copySavedPrivatePayment, samePrivatePayment, type SavedPrivatePayment } from './outbox.ts';
import { intentDomain, paymentFingerprint, readDappPayment, readDappPrivatePayment, requestFingerprint } from './payment.ts';
import type { CheckoutOptions, Confirm } from './permissions.ts';
import { PaymentHostError, isWordId, sessionScope, type PublicOutputResult } from './protocol.ts';
import { copyPrivateConsume } from './swap.ts';

const invalid = () => new PaymentHostError('invalid_request');
const sameAsset = (a: SwapAsset, b: SwapAsset) => a.amount === b.amount && a.faucetId === b.faucetId;

/** Match a frame request to a prepared review before asking the host to approve it. */
export function checkoutOrders<Mode extends ProvingMode>(options: CheckoutOptions<Mode>, origin: string, signal: AbortSignal, check: () => void) {
  const { session, journal, reviewRequest, confirmPayment, confirmApprovalRetry } = options;
  const scope = sessionScope(session);
  const { network } = scope;
  async function loadAccountId() {
    const { assetId } = await import('../miden/address.ts');
    return (input: string) => assetId(input, network);
  }
  const reportFailure = options.onPreparationError?.bind(options);
  function preparationFailed(error: unknown): never {
    check();
    if (reportFailure) notify(() => reportFailure(error));
    throw error;
  }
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
  const orders = createOrders({ session, journal, origin, sessionLifetime, signal, check, send, delivery });

  async function publicOrder(requestId: string, transaction: unknown, checkActive = check) {
    const intent = readDappPayment(transaction, session);
    if (!intent) throw invalid();
    const accountId = await loadAccountId();
    checkActive();
    try { intent.to = accountId(intent.to); intent.faucetId = accountId(intent.faucetId); }
    catch { throw invalid(); }
    const fingerprint = await paymentFingerprint(intent, network);
    checkActive();
    return { intent, accountId, order: { key: orders.keyFor(requestId), fingerprint } };
  }

  async function requestPayment(requestId: string, transaction: unknown) {
    const { intent, order, accountId } = await publicOrder(requestId, transaction);
    return orders.place(order, async () => {
      const inspect = await withHostDecision(sessionLifetime, signal, () => reviewRequest(Object.freeze({ ...scope, origin, requestId, sender: session.id,
        recipient: intent.to, faucetId: intent.faucetId, amount: intent.amount }), signal));
      check();
      if (inspect !== true) return orders.deny(order);
      let prepared: Review;
      try { prepared = await session.prepareSend({ ...intent, signal, reusePendingProposal: false }); }
      catch (error) { return preparationFailed(error); }
      const review = Object.freeze({ ...prepared, operation: Object.freeze({ ...prepared.operation }) });
      try {
        check();
        if (review.kind !== 'send' || review.visibility !== 'public' || review.amount !== intent.amount) throw invalid();
        try {
          if (accountId(review.recipient) !== intent.to || accountId(review.faucetId) !== intent.faucetId ||
              accountId(review.feeFaucetId) !== accountId(session.tokenId)) throw invalid();
        } catch { throw invalid(); }
        return await orders.approve(order, review, confirmPayment, confirmApprovalRetry);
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
      // A shared outbox may already identify this invoice as private even without a journal row.
      if (delivery.observedPayment(requestId)) return;
      const op = row?.operation;
      if (!op || row.denied || row.fingerprint !== order.fingerprint || !matchesDeployment(op, network) ||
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
    if (!matchesRecordScope(output, network) || verifiedId !== txId || !isWordId(noteId) || !inOperationWindow(operation, block) ||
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
    try { return accountIdHex(send.recipientId, network) === expected; } catch { return false; }
  }

  async function privateOrder(requestId: string, feature: keyof typeof privateIntents, transaction: unknown) {
    const payload = copyPrivateConsume(transaction, network)?.payload;
    if (!payload) throw invalid();
    const accountId = await loadAccountId();
    check();
    const { faucetId, amount, noteId, noteBytes } = payload;
    let issuer = faucetId, invalidIssuer = false;
    try { issuer = accountId(faucetId); }
    catch (error) {
      if (!(error instanceof PilotError)) throw error;
      if (feature !== 'privateP2idClaim') throw invalid();
      invalidIssuer = true;
    }
    const identity = [intentDomain(network, privateIntents[feature]), noteId, issuer, String(amount), noteBytes];
    if (invalidIssuer) identity.unshift('invalid-faucet');
    const fingerprint = feature + ':' + await requestFingerprint(identity);
    return { order: { key: orders.keyFor(requestId), fingerprint }, issuer, invalidIssuer, amount: BigInt(amount), noteId, noteBytes, accountId };
  }

  function disclosure<T extends SavedNetwork>(requestId: string, ask: Confirm<NetworkScope & { origin: string; requestId: string; disclosure: T }>, matches: (info: T) => boolean) {
    let asked = false, allowed: boolean | undefined;
    return {
      get allowed() { return allowed; },
      async confirm(info: T, preparation: AbortSignal) {
        check();
        if (asked || !matchesRecordScope(info, network) || !matches(info)) throw invalid();
        asked = true;
        const lifetime = AbortSignal.any([preparation, signal]);
        allowed = (await withHostDecision(sessionLifetime, lifetime, () => ask(Object.freeze({ ...scope, origin, requestId, disclosure: info }), lifetime))) === true;
        return allowed;
      },
    };
  }

  async function requestSwapFill(requestId: string, transaction: unknown) {
    if (!swap || !supportsSwap()) throw new PaymentHostError('unsupported_feature');
    const { order, issuer, amount, noteId, noteBytes, accountId } = await privateOrder(requestId, 'privateSwapFill', transaction);
    return orders.place(order, async () => {
      const { inspectCheckoutSwap } = await import('../miden/swaps/checkout.ts');
      check();
      const bytes = Uint8Array.from(atob(noteBytes), c => c.charCodeAt(0));
      let terms: ReturnType<typeof inspectCheckoutSwap>;
      try { terms = inspectCheckoutSwap(bytes, noteId, session.id, network); } catch { throw invalid(); }
      if (!sameAsset(terms.receive, { faucetId: issuer, amount })) throw invalid();
      const consent = disclosure(requestId, swap.confirmDisclosure, info => info.action === 'swap-fill' && info.noteId === noteId &&
        info.accountId === session.id && sameAsset(terms.pay, info.pay) && sameAsset(terms.receive, info.receive));
      let prepared: SwapFillReview;
      try {
        prepared = await session.prepareSwapFill!({ noteId, noteBytes: bytes, signal, reusePendingProposal: false,
          confirmDisclosure: consent.confirm });
      } catch (error) {
        check();
        if (consent.allowed === false) return orders.deny(order);
        return preparationFailed(error);
      }
      const review = Object.freeze({ ...prepared, pay: Object.freeze({ ...prepared.pay }), receive: Object.freeze({ ...prepared.receive }),
        operation: Object.freeze({ ...prepared.operation }) });
      try {
        check();
        if (consent.allowed === false) return await orders.deny(order);
        if (consent.allowed !== true || review.kind !== 'swap-fill' || review.noteId !== noteId || review.paybackVisibility !== 'private' ||
            !sameAsset(terms.pay, review.pay) || !sameAsset(terms.receive, review.receive) ||
            !terms.verifyReturn(review.makerId, review.paybackNoteId)) throw invalid();
        try { if (accountId(review.feeFaucetId) !== accountId(session.tokenId)) throw invalid(); }
        catch { throw invalid(); }
        return await orders.approve(order, review, swap.confirmSwapFill, swap.confirmApprovalRetry);
      } finally { session.cancelReview(review.id); }
    });
  }

  async function requestPrivateClaim(requestId: string, transaction: unknown) {
    if (!claim || !supportsPrivateClaim()) throw new PaymentHostError('unsupported_feature');
    const { order, issuer, invalidIssuer, amount, noteId, noteBytes, accountId } = await privateOrder(requestId, 'privateP2idClaim', transaction);
    return orders.place(order, async () => {
      if (invalidIssuer) return orders.rejectInvalidClaim(order);
      const { InvalidPrivatePaymentInput, inspectPrivateClaim, matchesExpectedClaimSender } = await import('../miden/notes/private.ts');
      check();
      const bytes = Uint8Array.from(atob(noteBytes), c => c.charCodeAt(0));
      let terms: ReturnType<typeof inspectPrivateClaim>;
      try { terms = inspectPrivateClaim(bytes, noteId, session.id, issuer, amount); }
      catch (error) {
        if (error instanceof InvalidPrivatePaymentInput) return orders.rejectInvalidClaim(order);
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
        if (consent.allowed === false) return orders.deny(order);
        if (consent.allowed === true && error instanceof PrivateClaimUnavailableError && error.noteId === noteId) {
          throw new PaymentHostError('note_unavailable');
        }
        return preparationFailed(error);
      }
      const review = Object.freeze({ ...prepared, operation: Object.freeze({ ...prepared.operation }) });
      try {
        check();
        if (consent.allowed === false) return await orders.deny(order);
        if (consent.allowed !== true || review.kind !== 'claim' || review.visibility !== 'private' || review.noteId !== noteId ||
            review.amount !== amount || review.faucetId !== issuer || review.recipientId !== session.id) throw invalid();
        try {
          if (accountId(review.senderId) !== review.senderId || accountId(review.feeFaucetId) !== accountId(session.tokenId)) throw invalid();
          const creatorMatches = terms.senderId !== undefined ? review.senderId === terms.senderId :
            matchesExpectedClaimSender(bytes, noteId, session.id, review.senderId);
          if (!creatorMatches) throw invalid();
        } catch { throw invalid(); }
        return await orders.approve(order, review, claim.confirmClaim, claim.confirmApprovalRetry);
      } finally { session.cancelReview(review.id); }
    });
  }

  async function requestPrivatePayment(requestId: string, transaction: unknown) {
    if (!send || !supportsPrivateSend()) throw new PaymentHostError('unsupported_feature');
    const intent = readDappPrivatePayment(transaction, session);
    if (!intent) throw invalid();
    const accountId = await loadAccountId();
    let recipient: string, issuer: string;
    try {
      recipient = accountId(intent.to);
      issuer = accountId(intent.faucetId);
      if (recipient !== accountId(send.recipientId) || recipient === session.id) throw invalid();
    } catch { throw invalid(); }
    const amount = intent.amount;
    const key = orders.keyFor(requestId);
    const order = { key, fingerprint: await privateSendFingerprint(key, recipient, issuer, amount) };
    return orders.place(order, async () => {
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
        if (consent.allowed === false) return orders.deny(order);
        return preparationFailed(error);
      }
      try {
        check();
        if (consent.allowed === false) return await orders.deny(order);
        if (consent.allowed !== true || prepared.kind !== 'send' || prepared.visibility !== 'private' ||
            prepared.amount !== amount || !/^0x[0-9a-f]{64}$/.test(prepared.noteId)) throw invalid();
        review = Object.freeze({ ...prepared, operation: Object.freeze({ ...prepared.operation }) });
        try {
          if (accountId(review.recipient) !== recipient || accountId(review.faucetId) !== issuer ||
              accountId(review.feeFaucetId) !== accountId(session.tokenId)) throw invalid();
        } catch { throw invalid(); }
        return await orders.approve(order, review, send.confirmPayment, send.confirmApprovalRetry, verifyFile);
      } finally { session.cancelReview(prepared.id); }
    });
  }

  return {
    requestPayment, requestSwapFill, requestPrivateClaim, requestPrivatePayment, getPublicPaymentOutput,
    supportsSwap, supportsPrivateClaim, supportsPrivateSend, matchesPrivateRecipient, supportsPublicPaymentOutput: () => !!outputReader,
    getStatus: orders.getStatus,
    getPrivatePaymentFile: orders.getPrivatePaymentFile,
    acknowledgePrivatePayment: orders.acknowledgePrivatePayment,
  };
}
