import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TransactionProver, type TransactionExecution } from '@miden-sdk/miden-sdk';
import { LocalProverUnavailableError } from '../src/miden/errors.ts';
import { proveLocally, startLocalProver } from '../src/miden/proving/local-prover.ts';

for (const outcome of ['cancel', 'module error', 'bad reply', 'message error', 'timeout', 'ready']) {
  test('local prover startup before signing handles ' + outcome, async t => {
    const lifetime = new AbortController();
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'Worker');
    const terminated = t.mock.fn();
    const sent: unknown[] = [];
    class WorkerStub {
      onmessage?: (event: { data: unknown }) => void;
      onmessageerror?: () => void;
      onerror?: (event: { preventDefault(): void }) => void;
      terminate = terminated;
      postMessage(data: unknown) {
        sent.push(data);
        queueMicrotask(() => {
          if (outcome === 'cancel') lifetime.abort();
          else if (outcome === 'module error') this.onerror?.({ preventDefault() {} });
          else if (outcome === 'message error') this.onmessageerror?.();
          else if (outcome === 'timeout') t.mock.timers.tick(30_000);
          else this.onmessage?.({ data: outcome });
        });
      }
    }
    Object.defineProperty(globalThis, 'Worker', { configurable: true, value: WorkerStub });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, 'Worker', previous);
      else Reflect.deleteProperty(globalThis, 'Worker');
    });
    if (outcome === 'timeout') t.mock.timers.enable({ apis: ['setTimeout'] });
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

// Node lacks the browser callback prover. Model its boundary without running a second prover in the test.
test('a local proof belongs to one worker dispatch and the reviewed execution', async t => {
  const worker = Object.getOwnPropertyDescriptor(globalThis, 'Worker');
  const factory = Object.getOwnPropertyDescriptor(TransactionProver, 'newCallbackProver');
  Object.defineProperty(globalThis, 'Worker', { configurable: true, value: class {} });
  Object.defineProperty(TransactionProver, 'newCallbackProver', { configurable: true, value: (run: unknown) => run });
  t.after(() => {
    if (worker) Object.defineProperty(globalThis, 'Worker', worker);
    else Reflect.deleteProperty(globalThis, 'Worker');
    if (factory) Object.defineProperty(TransactionProver, 'newCallbackProver', factory);
    else Reflect.deleteProperty(TransactionProver, 'newCallbackProver');
  });
  for (const outcome of ['ok', 'wrong id', 'no dispatch', 'twice', 'empty', 'error', 'message error', 'cancel']) {
    await t.test(outcome, async t => {
      const session = new AbortController();
      const bytes = Uint8Array.of(1, 2, 3);
      const post = t.mock.fn((message: unknown, transfer: Transferable[]) => {
        assert.deepEqual(message, { txId: 'original', result: bytes });
        assert.equal(transfer[0], bytes.buffer);
        if (outcome === 'cancel') session.abort();
        else if (outcome === 'error') prepared.onerror!(new Event('error') as ErrorEvent);
        else if (outcome === 'message error') prepared.onmessageerror!(new MessageEvent('messageerror'));
        else prepared.onmessage!(new MessageEvent('message', { data: outcome === 'empty' ? new Uint8Array() : Uint8Array.of(4) }));
      });
      const prepared = { postMessage: post } as unknown as Worker;
      const free = t.mock.fn();
      const proof = { proof: { id: () => ({ toHex: () => outcome === 'wrong id' ? 'other' : 'original' }), free } };
      const execution = {
        id: { toHex: () => 'original' }, result: { serialize: () => bytes },
        async prove({ prover }: { prover: () => Promise<Uint8Array> }) {
          if (outcome !== 'no dispatch') assert.deepEqual(await prover(), Uint8Array.of(4));
          if (outcome === 'twice') await prover();
          return proof;
        },
      } as unknown as TransactionExecution;
      const result = proveLocally(execution, session.signal, prepared);
      if (outcome === 'ok') assert.equal(await result, proof);
      else if (outcome === 'cancel') await assert.rejects(result, error => error === session.signal.reason);
      else await assert.rejects(result, { message: 'Local proving failed for this execution.' });
      assert.equal(post.mock.callCount(), outcome === 'no dispatch' ? 0 : 1);
      assert.equal(free.mock.callCount(), Number(outcome === 'wrong id' || outcome === 'no dispatch'));
    });
  }
});
