import { whileActive } from '../../lifetime.ts';
import { preparedCheckpoint } from './checkpoint.ts';
import { candidateTimeAtOrAfter } from './guardian-time.ts';
import type { AccountSigner } from '../guardian/authority.ts';
import type {
  AcknowledgedCheckpoint, CandidateAbandonmentOptions, CandidateAbandonmentRequest, ExpiredCandidateReview,
} from './types.ts';
import { postCandidateRequest } from '../guardian/client-compat.ts';
import { PilotError } from '../errors.ts';

type RequestOptions = {
  guardianUrl: string;
  signer: AccountSigner;
  review: ExpiredCandidateReview;
  saveCheckpoint: CandidateAbandonmentOptions['saveCheckpoint'];
  revalidate(): Promise<void>;
  check(): void;
  signal: AbortSignal;
  onDispatch?(): void;
};

/** End the caller's wait promptly before dispatch. An in-flight POST owns its eventual outcome. */
export function waitForCandidateRequest(signal: AbortSignal,
  reserve: (onDispatch: () => void) => Promise<CandidateAbandonmentRequest>): Promise<CandidateAbandonmentRequest> {
  signal.throwIfAborted();
  const pending = new AbortController();
  const cancel = () => pending.abort(signal.reason);
  const stopFollowing = () => signal.removeEventListener('abort', cancel);
  signal.addEventListener('abort', cancel, { once: true });
  return whileActive(pending.signal, () => reserve(stopFollowing)).finally(stopFollowing);
}

/** Request maintenance for one session-reviewed candidate using the owner's HTTP signer. */
export async function requestCandidateAbandonment({
  guardianUrl, signer, review, saveCheckpoint, revalidate, check, signal, onDispatch,
}: RequestOptions): Promise<CandidateAbandonmentRequest> {
  const prepared = preparedCheckpoint(review);
  const { accountId, nonce, proposalId } = prepared;
  const active = () => { signal.throwIfAborted(); check(); };
  active();
  if (!signer.signRequest) throw new PilotError('The owner wallet must support request-bound Guardian authentication.');
  const sign = signer.signRequest.bind(signer);
  const signWithSignal = signer.signRequestWithSignal?.bind(signer);
  const reply = await postCandidateRequest({
    guardianUrl, accountId, nonce, proposalId, signer, signal, check: active, onDispatch,
    prepare: () => whileActive(signal, () => saveCheckpoint(prepared, signal)),
    async signRequest(id, timestamp, payload, context) {
      // Keep the shared client's read reservation until revalidation drains, even on cancellation.
      await revalidate();
      active();
      const signature = await whileActive(signal, () => signWithSignal
        ? signWithSignal(id, timestamp, payload, signal, context) : sign(id, timestamp, payload, context));
      active();
      await revalidate();
      return signature;
    },
  });
  if (!reply || reply.accountId !== accountId || reply.nonce !== nonce || reply.commitment !== prepared.newCommitment ||
    !['pending', 'abandoned', 'retained'].includes(reply.state) ||
    ((reply.state === 'pending' || reply.abandonRequestedAt !== undefined) &&
      !candidateTimeAtOrAfter(reply.abandonRequestedAt, prepared.candidateTimestamp))) {
    return { status: 'requestUnknown', checkpoint: prepared };
  }
  const checkpoint: AcknowledgedCheckpoint = Object.freeze({ ...prepared, phase: 'acknowledged', guardianState: reply.state,
    ...(reply.abandonRequestedAt !== undefined && { abandonRequestedAt: reply.abandonRequestedAt }) });

  // A validated acknowledgement survives a failing or canceled second write, including a host disconnect.
  try {
    const saving = saveCheckpoint(checkpoint, signal).then(() => true, () => false);
    return { status: 'acknowledged', checkpoint, persisted: await whileActive(signal, () => saving) };
  } catch {
    return { status: 'acknowledged', checkpoint, persisted: false };
  }
}
