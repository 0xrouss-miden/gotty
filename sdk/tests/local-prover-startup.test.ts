import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LocalProverUnavailableError } from '../src/miden/errors.ts';
import { startLocalProver } from '../src/miden/proving/local-prover.ts';

for (const outcome of ['cancel', 'module error', 'bad reply', 'ready']) {
  test('local prover startup before signing handles ' + outcome, async t => {
    const lifetime = new AbortController();
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'Worker');
    const terminated = t.mock.fn();
    const sent: unknown[] = [];
    class WorkerStub {
      onmessage?: (event: { data: unknown }) => void;
      onerror?: (event: { preventDefault(): void }) => void;
      terminate = terminated;
      postMessage(data: unknown) {
        sent.push(data);
        queueMicrotask(() => {
          if (outcome === 'cancel') lifetime.abort();
          else if (outcome === 'module error') this.onerror?.({ preventDefault() {} });
          else this.onmessage?.({ data: outcome });
        });
      }
    }
    Object.defineProperty(globalThis, 'Worker', { configurable: true, value: WorkerStub });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, 'Worker', previous);
      else Reflect.deleteProperty(globalThis, 'Worker');
    });
    const startup = startLocalProver(lifetime.signal);
    if (outcome === 'ready') {
      const worker = await startup;
      assert.equal(terminated.mock.callCount(), 0);
      assert.equal(worker.onmessage, null);
      worker.terminate();
    } else if (outcome === 'cancel') await assert.rejects(startup, { name: 'AbortError' });
    else await assert.rejects(startup, LocalProverUnavailableError);
    assert.deepEqual(sent, ['initialize']);
    assert.equal(terminated.mock.callCount(), 1);
  });
}
