import { GuardianHttpClient, GuardianHttpError } from '@openzeppelin/guardian-client';
import { whileActive } from '../lifetime.ts';
import { candidateTimeAtOrAfter } from './candidate-time.ts';
import type { AccountSigner } from './authority.ts';
import type {
  CandidateAbandonmentCheckpoint, CandidateAbandonmentOptions, CandidateAbandonmentRequest, ExpiredCandidateReview,
} from './candidate-types.ts';
import { PilotError } from './errors.ts';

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

function preparedCheckpoint(review: ExpiredCandidateReview) {
  const { version, network, guardianCommitment, accountId, nonce, proposalId, txId, prevCommitment, newCommitment,
    boundBlock, boundBlockCommitment, approvalExpiresAt, candidateTimestamp } = review;
  return Object.freeze({ version, network, guardianCommitment, accountId, nonce, proposalId, txId, prevCommitment,
    newCommitment, boundBlock, boundBlockCommitment, approvalExpiresAt, candidateTimestamp, phase: 'prepared' } as const);
}

/** Request maintenance for one session-reviewed candidate using the owner's HTTP signer. */
export async function requestCandidateAbandonment({
  guardianUrl, signer, review, saveCheckpoint, revalidate, check, signal, onDispatch,
}: RequestOptions): Promise<CandidateAbandonmentRequest> {
  const prepared = preparedCheckpoint(review);
  const { accountId, nonce, proposalId } = prepared;
  const body = JSON.stringify({ account_id: accountId, nonce, proposal_id: proposalId });
  const active = () => { signal.throwIfAborted(); check(); };
  active();
  if (!signer.signRequest) throw new PilotError('The owner wallet must support request-bound Guardian authentication.');
  const sign = signer.signRequest.bind(signer);
  const signWithSignal = signer.signRequestWithSignal?.bind(signer);
  const guardian = new GuardianHttpClient(guardianUrl);
  let prompted = false;
  let signed = false;
  let dispatched = false;
  let refusal: GuardianHttpError | undefined;
  guardian.setSigner({
    ...signer,
    async signRequest(id, timestamp, payload) {
      active();
      if (prompted || id !== accountId || new TextDecoder().decode(payload.toBytes()) !== body) {
        throw new PilotError('The candidate signing request does not match the reviewed operation.');
      }
      prompted = true;
      // These reads temporarily guard the shared Guardian client. Retain its reservation
      // until the underlying read restores the client, including after cancellation.
      await revalidate();
      active();
      const signature = await whileActive(signal, () => signWithSignal
        ? signWithSignal(id, timestamp, payload, signal) : sign(id, timestamp, payload));
      active();
      await revalidate();
      active();
      signed = true;
      return signature;
    },
  });

  // Guardian 0.20 has no public transport hook. Scope the guard to this disposable client. The official
  // transport still assembles its headers and typed errors, and the official endpoint decodes the reply.
  const transport = Reflect.get(guardian, 'fetch');
  if (typeof transport !== 'function') throw new PilotError('This Guardian client cannot send a reviewed candidate request.');
  Object.defineProperty(guardian, 'fetch', { value: async (path: string, init: RequestInit): Promise<Response> => {
    active();
    if (!signed || dispatched || path !== '/delta/candidate/abandon' || init.method !== 'POST' || init.body !== body) {
      throw new PilotError('The Guardian request does not match the reviewed candidate.');
    }
    // Mark dispatch synchronously after the final authorization check and before invoking fetch.
    onDispatch?.();
    dispatched = true;
    try {
      const response: Response = await transport.call(guardian, path, { ...init, signal, redirect: 'error' });
      if (response.status !== 202) throw new PilotError('Guardian returned an unexpected candidate response.');
      return response;
    } catch (error) {
      if (error instanceof GuardianHttpError && error.status >= 400 && error.status < 500 && error.code) {
        refusal = error;
        // Guardian retries authentication_replay with a new wallet signature. End this action at its first response.
        throw new PilotError('Guardian declined the candidate request.', { cause: error });
      }
      throw error;
    }
  } });

  await whileActive(signal, () => saveCheckpoint(prepared, signal));
  active();
  let checkpoint: Extract<CandidateAbandonmentCheckpoint, { phase: 'acknowledged' }>;
  try {
    const reply = await guardian.abandonCandidate(accountId, nonce, proposalId);
    if (reply.accountId !== accountId || reply.nonce !== nonce || reply.commitment !== prepared.newCommitment ||
      !['pending', 'abandoned', 'retained'].includes(reply.state) ||
      ((reply.state === 'pending' || reply.abandonRequestedAt !== undefined) &&
        !candidateTimeAtOrAfter(reply.abandonRequestedAt, prepared.candidateTimestamp))) {
      return { status: 'requestUnknown', checkpoint: prepared };
    }
    checkpoint = Object.freeze({ ...prepared, phase: 'acknowledged', guardianState: reply.state,
      ...(reply.abandonRequestedAt !== undefined && { abandonRequestedAt: reply.abandonRequestedAt }) });
  } catch (error) {
    if (refusal) throw refusal;
    if (!dispatched) throw error;
    return { status: 'requestUnknown', checkpoint: prepared };
  }

  // A validated acknowledgement survives a failing or canceled second write, including a host disconnect.
  try {
    const saving = saveCheckpoint(checkpoint, signal).then(() => true, () => false);
    return { status: 'acknowledged', checkpoint, persisted: await whileActive(signal, () => saving) };
  } catch {
    return { status: 'acknowledged', checkpoint, persisted: false };
  }
}
