import type { MidenClient } from '@miden-sdk/miden-sdk';
import type { GuardianHttpClient, SessionEndReason, Signer } from '@openzeppelin/guardian-client';
import { whileActive } from '../lifetime.ts';
import { GuardianSessionEndedError, PilotError } from './errors.ts';

type AccountSigner = Signer & {
  bindAccountKey?(client: MidenClient, accountId: string): Promise<void>;
  signCommitmentWithSignal?(id: string, signal: AbortSignal): Promise<string>;
};

/** Run inside this account's exclusive operation. Guardian 0.20 checks getSession again after
 * signing the HTTP request, immediately before fetch, including when a queued write retries. */
export async function guardGuardianExecution<T>(guardian: GuardianHttpClient, check: () => void, execute: () => Promise<T>): Promise<T> {
  const methods = ['getSession', 'signDeltaProposal', 'pushDelta'] as const;
  const originals = methods.map(name => ({ name, own: Object.getOwnPropertyDescriptor(guardian, name) }));
  try {
    for (const name of methods) {
      const method = guardian[name];
      Object.defineProperty(guardian, name, { configurable: true, writable: true, value: (...args: unknown[]) => {
        check();
        const result = Reflect.apply(method, guardian, args);
        check();
        return result;
      } });
    }
    return await execute();
  } finally {
    for (const { name, own } of originals) {
      if (own) Object.defineProperty(guardian, name, own);
      else Reflect.deleteProperty(guardian, name);
    }
  }
}

/** Guardian can request a wallet signature in the same call that detects a lost grant. */
export function createAccountAuthority(source: AccountSigner, assertHost: () => void, host?: AbortSignal) {
  const lifetime = new AbortController();
  const signal = host ? AbortSignal.any([host, lifetime.signal]) : lifetime.signal;
  let approval: { id: string; signal: AbortSignal } | undefined;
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

  const signReviewed = guard<[string, AbortSignal], string>(source.signCommitmentWithSignal ?? source.signCommitment);
  const signer: AccountSigner = {
    commitment: source.commitment,
    publicKey: source.publicKey,
    scheme: source.scheme,
    requestAuthFormat: source.requestAuthFormat,
    proposalMessageFormat: source.proposalMessageFormat,
    signAccountIdWithTimestamp: guard(source.signAccountIdWithTimestamp),
    signRequest: source.signRequest && guard(source.signRequest),
    signLookupMessage: source.signLookupMessage && guard(source.signLookupMessage),
    signSessionGrant: source.signSessionGrant && guard(source.signSessionGrant),
    signSessionRevokeAll: source.signSessionRevokeAll && guard(source.signSessionRevokeAll),
    bindAccountKey: source.bindAccountKey && guard(source.bindAccountKey),
    async signCommitment(id) {
      assertActive();
      if (!approval || approval.id !== id.toLowerCase()) throw new PilotError('Review the transaction before signing.');
      // Guardian uploads the approval as soon as the signer returns it.
      const operation = approval.signal;
      return whileActive(operation, () => signReviewed(id, operation));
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
    async approve<T>(id: string, operation: AbortSignal, sign: () => Promise<T>): Promise<T> {
      assertActive();
      operation.throwIfAborted();
      approval = { id: id.toLowerCase(), signal: operation };
      try { return await sign(); }
      finally { approval = undefined; }
    },
  };
}
