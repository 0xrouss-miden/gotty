import { GuardianHttpClient, GuardianHttpError, type Signer } from '@openzeppelin/guardian-client';
import { PilotError } from '../errors.ts';

// Guardian 0.22 has no per-request dispatch hook. Guard only the client owned
// by the account reservation. Wait for the request to settle before release.
type Method = (...args: never[]) => unknown;
type Override = { target: object; name: string; wrap: (original: Method) => Method };

async function withOverrides<T>(changes: Override[], run: () => Promise<T>): Promise<T> {
  // Validate the whole group before changing any method, including inherited ones.
  const methods = changes.map(({ target, name, wrap }) => {
    const own = Object.getOwnPropertyDescriptor(target, name);
    const method: unknown = Reflect.get(target, name);
    if (typeof method !== 'function' || (own ? !own.configurable : !Object.isExtensible(target))) {
      throw new PilotError(`This client cannot guard the required ${name} method.`);
    }
    return { target, name, own, replacement: wrap(method.bind(target)) };
  });
  const installed: typeof methods = [];
  try {
    for (const method of methods) {
      Object.defineProperty(method.target, method.name, { configurable: true, writable: true, value: method.replacement });
      installed.push(method);
    }
    return await run();
  } finally {
    for (const { target, name, own, replacement } of installed.reverse()) {
      if (Object.getOwnPropertyDescriptor(target, name)?.value !== replacement) continue;
      if (own) Object.defineProperty(target, name, own);
      else Reflect.deleteProperty(target, name);
    }
  }
}

type MethodName<C> = { [K in keyof C]-?: C[K] extends Method ? K : never }[keyof C] & string;

function guardCall<C extends object>(target: C, name: MethodName<C>, check: () => void, before?: () => Promise<void>): Override {
  return { target, name, wrap(method) {
    const invoke = (...args: never[]) => {
      check();
      const result = method(...args);
      if (result instanceof Promise) return result.finally(check);
      check();
      return result;
    };
    return before ? async (...args: never[]) => { check(); await before(); return invoke(...args); } : invoke;
  } };
}

type GuardianTransport = (path: string, init: RequestInit) => Promise<Response>;

/** Apply only to a newly constructed session-owned client. No redirect may receive signed headers or private state. */
export function secureGuardian(guardian: GuardianHttpClient, lifetime?: AbortSignal, verifyIdentity?: () => Promise<unknown>) {
  const request: unknown = Reflect.get(guardian, 'fetch');
  if (typeof request !== 'function') throw new PilotError('This Guardian client cannot restrict redirects.');
  const send = request.bind(guardian) as GuardianTransport;
  const dispatch: GuardianTransport = async (path, init) => {
    // These signed reads/grants follow a wallet prompt which can outlast the opening checks.
    if (verifyIdentity && (path.startsWith('/state/lookup?') || path === '/session')) {
      lifetime?.throwIfAborted();
      await verifyIdentity();
    }
    // Logout revokes a captured grant after the session has ended. Give it its own deadline.
    const signals = [AbortSignal.timeout(35_000)];
    if (init.signal) signals.push(init.signal);
    if (lifetime && path !== '/session/logout') signals.push(lifetime);
    const signal = AbortSignal.any(signals);
    signal.throwIfAborted();
    return send(path, { ...init, redirect: 'error', credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer', signal });
  };
  Object.defineProperty(guardian, 'fetch', { configurable: true, writable: true, value: dispatch });
  return guardian;
}

/** Preserve the pinned client's signing and response handling. */
function withGuardianTransport<T>(guardian: GuardianHttpClient, wrap: (send: GuardianTransport) => GuardianTransport,
  run: () => Promise<T>): Promise<T> {
  return withOverrides([{ target: guardian, name: 'fetch', wrap: method => wrap(method as GuardianTransport) }], run);
}

/** Guardian checks getSession after signing each authenticated read and immediately before dispatch. */
export function guardGuardianRead<T>(guardian: GuardianHttpClient, check: () => void, read: () => Promise<T>): Promise<T> {
  return withOverrides([guardCall(guardian, 'getSession', check)], read);
}

export function guardGuardianExecution<T>(guardian: GuardianHttpClient, check: () => void, execute: () => Promise<T>,
  beforeWrite?: () => Promise<void>): Promise<T> {
  return withOverrides([
    guardCall(guardian, 'getSession', check),
    guardCall(guardian, 'signDeltaProposal', check, beforeWrite),
    guardCall(guardian, 'pushDelta', check, beforeWrite),
  ], execute);
}

// A local refusal before fetch must never look like a lost HTTP reply to the publication handler.
class DispatchBlockedError extends PilotError {}

/** Recheck every signed delivery, including the client's automatic replay retries. */
export function guardGuardianDispatch<T>(guardian: GuardianHttpClient, check: () => void,
  beforeWrite: ((kind: 'approval' | 'execution') => Promise<void>) | undefined, run: () => Promise<T>): Promise<T> {
  return withGuardianTransport(guardian, send => async (path, init) => {
    // Closing the wallet revokes its own session independently of the payment.
    if (path === '/session/logout' && init.method === 'POST') return send(path, init);
    check();
    if (init.method === 'GET') return send(path, init);
    const approval = path === '/delta/proposal' && (init.method === 'POST' || init.method === 'PUT');
    const execution = path === '/delta' && init.method === 'POST';
    if (!approval && !execution) throw new PilotError('Unsupported Guardian payment route.');
    if (beforeWrite) {
      const grant = guardian.getSession();
      try { await beforeWrite(approval ? 'approval' : 'execution'); }
      catch (cause) { throw new DispatchBlockedError('The payment stopped before dispatch.', { cause }); }
      check();
      if (guardian.getSession() !== grant) throw new PilotError('The Guardian session changed before dispatch.');
      check();
    }
    return send(path, init);
  }, run).catch(error => {
    if (error instanceof DispatchBlockedError) throw error.cause;
    throw error;
  });
}

type CandidatePost = {
  guardianUrl: string;
  accountId: string;
  nonce: number;
  proposalId: string;
  signal: AbortSignal;
  signer: Signer;
  signRequest: NonNullable<Signer['signRequest']>;
  prepare(): Promise<void>;
  check(): void;
  onDispatch?(): void;
};

/** Notify the host exactly once at the transport boundary. An uncertain POST cannot be repeated automatically. */
export async function postCandidateRequest({
  guardianUrl, accountId, nonce, proposalId, signer, signRequest, prepare, check, signal, onDispatch,
}: CandidatePost) {
  const guardian = secureGuardian(new GuardianHttpClient(guardianUrl), signal);
  const body = JSON.stringify({ account_id: accountId, nonce, proposal_id: proposalId });
  let prompted = false;
  let signed = false;
  let dispatched = false;
  let refusal: GuardianHttpError | undefined;
  guardian.setSigner({
    ...signer,
    async signRequest(id, timestamp, payload, context) {
      check();
      if (prompted || id !== accountId || new TextDecoder().decode(payload.toBytes()) !== body) {
        throw new PilotError('The candidate signing request does not match the reviewed operation.');
      }
      prompted = true;
      const signature = await signRequest(id, timestamp, payload, context);
      check();
      signed = true;
      return signature;
    },
  });

  const guardDispatch = (send: GuardianTransport): GuardianTransport => async (path, init) => {
    check();
    if (!signed || dispatched || path !== '/delta/candidate/abandon' || init.method !== 'POST' || init.body !== body) {
      throw new PilotError('The Guardian request does not match the reviewed candidate.');
    }
    // Mark dispatch synchronously after the final authorization check and before invoking fetch.
    onDispatch?.();
    dispatched = true;
    try {
      const response = await send(path, { ...init, signal, redirect: 'error' });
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
  };

  try {
    const result = await withGuardianTransport(guardian, guardDispatch, async () => {
      await prepare();
      check();
      return guardian.abandonCandidate(accountId, nonce, proposalId);
    });
    if (!dispatched) throw new PilotError('Guardian returned without submitting the reviewed request.');
    return result;
  } catch (error) {
    if (refusal) throw refusal;
    if (!dispatched) throw error;
    return null;
  }
}

/** A registration may share private state once. Check the owner and canonical state again after the wallet prompt. */
export function guardGuardianRegistration<T>(guardian: GuardianHttpClient, verify: () => Promise<void>, register: () => Promise<T>,
  onDispatch?: () => void) {
  let dispatched = false;
  return withGuardianTransport(guardian, send => async (path, init) => {
    if (init.method === 'GET') return send(path, init);
    if (dispatched || path !== '/configure' || init.method !== 'POST') {
      throw new PilotError('Check the existing Guardian registration before trying again.');
    }
    dispatched = true;
    await verify();
    onDispatch?.();
    try { return await send(path, init); }
    catch (error) {
      // Upstream retries this response with a fresh owner signature. Registration consent covers one request.
      if (error instanceof GuardianHttpError && error.code === 'authentication_replay') {
        throw new PilotError('Check the existing Guardian registration before trying again.', { cause: error });
      }
      throw error;
    }
  }, register);
}
