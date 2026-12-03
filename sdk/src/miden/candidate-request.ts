import { GuardianHttpClient, GuardianHttpError } from '@openzeppelin/guardian-client';
import { whileActive } from '../lifetime.ts';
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
};

function preparedCheckpoint(review: ExpiredCandidateReview) {
  const { version, network, guardianCommitment, accountId, nonce, proposalId, txId, prevCommitment, newCommitment,
    boundBlock, boundBlockCommitment, approvalExpiresAt, candidateTimestamp } = review;
  return Object.freeze({ version, network, guardianCommitment, accountId, nonce, proposalId, txId, prevCommitment,
    newCommitment, boundBlock, boundBlockCommitment, approvalExpiresAt, candidateTimestamp, phase: 'prepared' } as const);
}

/** Guardian emits RFC 3339 UTC and may include nanoseconds. Reject dates normalized by Date.parse, such as February 30. */
function validRequestTime(value: unknown, candidateTimestamp: string): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|\+00:00)$/.test(value)) return false;
  const millis = Date.parse(value);
  if (!Number.isFinite(millis) || new Date(millis).toISOString().slice(0, 10) !== value.slice(0, 10)) return false;
  const created = Date.parse(candidateTimestamp);
  const fraction = (stamp: string) => (/\.(\d+)/.exec(stamp)?.[1] ?? '').padEnd(9, '0');
  return millis > created || (millis === created && fraction(value) >= fraction(candidateTimestamp));
}

/** Request maintenance for one session-reviewed candidate using the owner's HTTP signer. */
export async function requestCandidateAbandonment({
  guardianUrl, signer, review, saveCheckpoint, revalidate, check, signal,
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
      await whileActive(signal, revalidate);
      active();
      const signature = await whileActive(signal, () => signWithSignal
        ? signWithSignal(id, timestamp, payload, signal) : sign(id, timestamp, payload));
      active();
      await whileActive(signal, revalidate);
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
        !validRequestTime(reply.abandonRequestedAt, prepared.candidateTimestamp))) {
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
