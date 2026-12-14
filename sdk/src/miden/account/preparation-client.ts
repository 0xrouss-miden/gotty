import type { MidenClient } from '@miden-sdk/miden-sdk';
import { PilotError } from '../errors.ts';

type AsyncMethod<T> = {
  [K in keyof T]-?: T[K] extends (...args: never[]) => Promise<unknown> ? K : never
}[keyof T];

/**
 * MultisigClient accepts a MidenClient but performs several asynchronous calls
 * per operation. Give it the same session-owned view as the wallet so a canceled
 * preparation stops at the next boundary without modifying any native methods.
 */
export function preparationClient(native: MidenClient) {
  let active: (() => void) | undefined;
  const validate: (() => void)[] = [];

  function view<T extends object>(target: T, methods: AsyncMethod<T>[], resources?: Partial<T>): T {
    const guarded = new Set<PropertyKey>(methods);
    validate.push(() => {
      for (const name of methods) {
        if (typeof target[name] !== 'function') throw new PilotError(`This client cannot guard the required ${String(name)} method.`);
      }
    });
    return new Proxy(target, {
      get(source, key) {
        if (resources && Object.hasOwn(resources, key)) return Reflect.get(resources, key);
        // Native classes use private fields. Always use the real receiver, including for getters.
        const value: unknown = Reflect.get(source, key, source);
        if (typeof value !== 'function') return value;
        if (!guarded.has(key)) return value.bind(source);
        return (...args: unknown[]) => {
          const check = active;
          check?.();
          const result: unknown = Reflect.apply(value, source, args);
          return check ? Promise.resolve(result).finally(check) : result;
        };
      },
    });
  }

  const client = view(native, ['getSyncHeight', 'syncChain', 'feeAwareTransactionRequestBuilder'], {
    accounts: view(native.accounts, ['get', 'insert']),
    notes: view(native.notes, ['get', 'import']),
    transactions: view(native.transactions, ['preview']),
  });

  return {
    client,
    async guard<T>(check: () => void, run: () => Promise<T>): Promise<T> {
      if (active) throw new PilotError('Another note preparation is active.');
      check();
      for (const verify of validate) verify();
      active = check;
      try { return await run(); }
      finally { active = undefined; }
    },
  };
}
