import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { TransactionProver, Word, type MidenClient } from '@miden-sdk/miden-sdk';

export function useLocalProver(t: TestContext, device: MidenClient, expectedEndpoint?: string) {
  const execute = device.transactions.executeRequest.bind(device.transactions);
  t.mock.method(device.transactions, 'executeRequest', async (...args: Parameters<typeof execute>) => {
    const executed = await execute(...args);
    const prove = executed.prove.bind(executed);
    t.mock.method(executed, 'prove', (options?: Parameters<typeof prove>[0]) => {
      if (expectedEndpoint) assert.equal(options?.prover?.endpoint(), expectedEndpoint);
      return prove({ prover: TransactionProver.newLocalProver() });
    });
    return executed;
  });
}

/** Switch from a blocked module to a worker that loads but cannot prove. */
export function unavailableWorker(t: TestContext, blocked = true) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'Worker');
  Object.defineProperty(globalThis, 'Worker', { configurable: true, value: class {
    onmessage?: (event: { data: unknown }) => void;
    constructor() { if (blocked) throw new Error('Proof worker unavailable on this device'); }
    postMessage(data: unknown) {
      queueMicrotask(() => this.onmessage?.({ data: data === 'initialize' ? 'ready' : null }));
    }
    terminate() { this.onmessage = undefined; }
  } });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'Worker', previous);
    else Reflect.deleteProperty(globalThis, 'Worker');
  });
  return (available = true) => { blocked = !available; };
}

/** The multisig client calls Word.free() when reading a summary's bound block. Node's native words are GC-owned. */
export function supportNativeSummary(t: TestContext) {
  if (typeof Word.prototype.free !== 'function') {
    Object.defineProperty(Word.prototype, 'free', { value() {}, configurable: true });
    t.after(() => { Reflect.deleteProperty(Word.prototype, 'free'); });
  }
}
