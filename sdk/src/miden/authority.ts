import type { MidenClient } from '@miden-sdk/miden-sdk';
import type { GuardianHttpClient, RequestAuthPayload, SessionEndReason, Signer } from '@openzeppelin/guardian-client';
import { whileActive } from '../lifetime.ts';
import { GuardianSessionEndedError, PilotError } from './errors.ts';

export type AccountSigner = Signer & {
  bindAccountKey?(client: MidenClient, accountId: string): Promise<void>;
  signCommitmentWithSignal?(id: string, signal: AbortSignal, beforePrompt?: () => Promise<void>): Promise<string>;
  signRequestWithSignal?(id: string, timestamp: number, payload: RequestAuthPayload, signal: AbortSignal): Promise<string>;
};

/** These methods belong to one account client, reserved by its enclosing exclusive operation. */
async function guardCalls<T>(methods: readonly (readonly [object, string, (() => Promise<void>)?])[], check: () => void, execute: () => Promise<T>): Promise<T> {
  const originals = methods.map(([target, name]) => ({ target, name, own: Object.getOwnPropertyDescriptor(target, name) }));
  try {
    for (const [target, name, beforeCall] of methods) {
      const method = Reflect.get(target, name);
      const invoke = (...args: unknown[]) => {
        check();
        const result = Reflect.apply(method, target, args);
        if (result instanceof Promise) return result.finally(check);
        check();
        return result;
      };
      Object.defineProperty(target, name, { configurable: true, writable: true, value: beforeCall
        ? async (...args: unknown[]) => { check(); await beforeCall(); return invoke(...args); } : invoke });
    }
    return await execute();
  } finally {
    for (const { target, name, own } of originals) {
      if (own) Object.defineProperty(target, name, own);
      else Reflect.deleteProperty(target, name);
    }
  }
}

/** Guardian 0.20 checks getSession after signing the HTTP request, immediately before fetch and on retries. */
export function guardGuardianExecution<T>(guardian: GuardianHttpClient, check: () => void, execute: () => Promise<T>, beforeWrite?: () => Promise<void>): Promise<T> {
  return guardCalls([[guardian, 'getSession'], [guardian, 'signDeltaProposal', beforeWrite], [guardian, 'pushDelta', beforeWrite]], check, execute);
}

/** Guardian 0.20 authenticates each delivery and replay before calling this account client's transport. */
export async function guardGuardianDispatch<T>(guardian: GuardianHttpClient, check: () => void,
  beforeWrite: ((kind: 'approval' | 'execution') => Promise<void>) | undefined, run: () => Promise<T>): Promise<T> {
  const original = Object.getOwnPropertyDescriptor(guardian, 'fetch');
  const transport = Reflect.get(guardian, 'fetch');
  if (typeof transport !== 'function') throw new PilotError('This Guardian client cannot dispatch a reviewed transaction.');
  const send = async (path: string, init: RequestInit): Promise<Response> => {
    check();
    const approval = path === '/delta/proposal' && (init.method === 'POST' || init.method === 'PUT');
    const execution = path === '/delta' && init.method === 'POST';
    if (beforeWrite && (approval || execution)) {
      const grant = guardian.getSession();
      await beforeWrite(approval ? 'approval' : 'execution');
      check();
      if (grant && guardian.getSession() !== grant) throw new PilotError('The Guardian session changed before dispatch.');
      check();
    }
    return transport.call(guardian, path, init);
  };
  Object.defineProperty(guardian, 'fetch', { configurable: true, writable: true, value: send });
  try { return await run(); }
  finally {
    if (original) Object.defineProperty(guardian, 'fetch', original);
    else Reflect.deleteProperty(guardian, 'fetch');
  }
}

/** Guardian checks its delegated session after signing each authenticated read, just before fetch. */
export function guardGuardianRead<T>(guardian: GuardianHttpClient, check: () => void, read: () => Promise<T>): Promise<T> {
  return guardCalls([[guardian, 'getSession']], check, read);
}

/** Guardian 0.20 composes multiple Miden calls inside a single import or preview helper. */
export function guardNotePreparation<T>(client: MidenClient, guardian: GuardianHttpClient, check: () => void, prepare: () => Promise<T>): Promise<T> {
  return guardCalls([
    [guardian, 'getSession'], [client, 'getSyncHeight'], [client, 'syncChain'], [client, 'feeAwareTransactionRequestBuilder'],
    [client.accounts, 'get'], [client.accounts, 'insert'], [client.notes, 'get'], [client.notes, 'import'], [client.transactions, 'preview'],
  ], check, prepare);
}

/** Guardian can request a wallet signature in the same call that detects a lost grant. */
export function createAccountAuthority(source: AccountSigner, assertHost: () => void, host?: AbortSignal) {
  const lifetime = new AbortController();
  const signal = host ? AbortSignal.any([host, lifetime.signal]) : lifetime.signal;
  let approval: { id: string; signal: AbortSignal; beforeSign?: (active: AbortSignal) => Promise<void> } | undefined;
  let executing: AbortSignal | undefined;
  let reading = 0;

  function assertActive() {
    signal.throwIfAborted();
    try { assertHost(); }
    catch (error) { lifetime.abort(error); throw error; }
  }

  function guard<Args extends unknown[], T>(method: (...args: Args) => T | Promise<T>) {
    return (...args: Args) => whileActive(executing ?? signal, async () => {
      assertActive();
      if (reading) throw new PilotError('This account read requires fresh Guardian authorization. Reconnect to Miden.');
      const result = await method.apply(source, args);
      assertActive();
      return result;
    });
  }

  const signReviewed = guard<[string, AbortSignal, (() => Promise<void>)?], string>(source.signCommitmentWithSignal ?? source.signCommitment);
  const signer: AccountSigner = {
    commitment: source.commitment,
    publicKey: source.publicKey,
    scheme: source.scheme,
    requestAuthFormat: source.requestAuthFormat,
    proposalMessageFormat: source.proposalMessageFormat,
    signAccountIdWithTimestamp: guard(source.signAccountIdWithTimestamp),
    signRequest: source.signRequest && guard(source.signRequest),
    signRequestWithSignal: source.signRequestWithSignal && guard(source.signRequestWithSignal),
    signLookupMessage: source.signLookupMessage && guard(source.signLookupMessage),
    signSessionGrant: source.signSessionGrant && guard(source.signSessionGrant),
    signSessionRevokeAll: source.signSessionRevokeAll && guard(source.signSessionRevokeAll),
    bindAccountKey: source.bindAccountKey && guard(source.bindAccountKey),
    async signCommitment(id) {
      assertActive();
      if (!approval || approval.id !== id.toLowerCase()) throw new PilotError('Review the transaction before signing.');
      // Guardian uploads the approval as soon as the signer returns it.
      const { signal: operation, beforeSign } = approval;
      operation.throwIfAborted();
      if (!beforeSign) return whileActive(operation, () => signReviewed(id, operation));
      // A connector may finish a device check after cancel, or retain the callback after returning a signature.
      const prompt = new AbortController();
      const active = AbortSignal.any([operation, prompt.signal]);
      const recheck = () => whileActive(active, () => beforeSign(active));
      try {
        await recheck();
        return await whileActive(operation, () => signReviewed(id, operation, recheck));
      } finally { prompt.abort(); }
    },
  };
  return {
    signer, signal, assertActive,
    /** A wallet-authenticated fallback for a built-in transaction shares the lifetime of that specific payment. */
    async withExecutionSignal<T>(operation: AbortSignal, prepare: () => Promise<T>): Promise<T> {
      operation.throwIfAborted();
      const previous = executing;
      executing = operation;
      try { return await prepare(); } finally { executing = previous; }
    },
    /** A Guardian request that falls back to the wallet must never dispatch a prompt during a read. */
    async readOnly<T>(read: () => Promise<T>): Promise<T> {
      assertActive();
      reading++;
      try { return await read(); }
      finally { reading--; }
    },
    close: () => lifetime.abort(),
    onGrantEnded(reason: SessionEndReason) {
      if (reason !== 'logout') lifetime.abort(new GuardianSessionEndedError(reason));
    },
    async approve<T>(id: string, operation: AbortSignal, sign: () => Promise<T>, beforeSign?: (active: AbortSignal) => Promise<void>): Promise<T> {
      assertActive();
      operation.throwIfAborted();
      approval = { id: id.toLowerCase(), signal: operation, beforeSign };
      try { return await sign(); }
      finally { approval = undefined; }
    },
  };
}
