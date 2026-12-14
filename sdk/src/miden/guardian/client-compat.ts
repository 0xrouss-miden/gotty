import type { GuardianHttpClient } from '@openzeppelin/guardian-client';
import { PilotError } from '../errors.ts';

// Guardian 0.21 has no per-request dispatch hook. Guard only the client owned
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

export type GuardianTransport = (path: string, init: RequestInit) => Promise<Response>;

/** The only access to the pinned client's private transport. Retain its signing and response handling. */
export function withGuardianTransport<T>(guardian: GuardianHttpClient, wrap: (send: GuardianTransport) => GuardianTransport,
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
      await beforeWrite(approval ? 'approval' : 'execution');
      check();
      if (guardian.getSession() !== grant) throw new PilotError('The Guardian session changed before dispatch.');
      check();
    }
    return send(path, init);
  }, run);
}
