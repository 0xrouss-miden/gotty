import { TransactionProver, type TransactionExecution, type TransactionProof } from '@miden-sdk/miden-sdk';
import { LocalProverUnavailableError, PilotError } from '../errors.ts';
import { withNativeHandles } from '../native-handles.ts';
import { assertLocalProvingAvailable } from './policy.ts';

/** Load the actual module and WASM before wallet consent. No witness is sent during startup. */
export async function startLocalProver(signal: AbortSignal): Promise<Worker> {
  signal.throwIfAborted();
  assertLocalProvingAvailable();
  let worker: Worker;
  try {
    // Keep the worker URL static so the browser bundler packages the module and its ST WASM.
    worker = new Worker(new URL('./local-prover.worker.js', import.meta.url), { type: 'module' });
  } catch { throw new LocalProverUnavailableError(); }
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort: (() => void) | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      signal.throwIfAborted();
      const fail = () => reject(new LocalProverUnavailableError());
      timer = setTimeout(fail, 30_000);
      worker.onmessage = event => event.data === 'ready' ? resolve() : fail();
      worker.onerror = event => { event.preventDefault(); fail(); };
      worker.onmessageerror = fail;
      worker.postMessage('initialize');
    });
    signal.throwIfAborted();
    return worker;
  } catch {
    worker.terminate();
    signal.throwIfAborted();
    throw new LocalProverUnavailableError();
  } finally {
    clearTimeout(timer);
    if (abort) signal.removeEventListener('abort', abort);
    worker.onmessage = worker.onerror = worker.onmessageerror = null;
  }
}

async function proveInWorker(execution: TransactionExecution, txId: string, signal: AbortSignal, prepared?: Worker): Promise<Uint8Array> {
  signal.throwIfAborted();
  const worker = prepared ?? await startLocalProver(signal);
  let abort: (() => void) | undefined;
  try {
    return await new Promise<Uint8Array>((resolve, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      signal.throwIfAborted();
      worker.onmessage = ({ data }: MessageEvent<unknown>) => {
        if (data instanceof Uint8Array && data.byteLength) resolve(data);
        else reject(new PilotError('The local worker could not produce a proof.'));
      };
      worker.onerror = event => {
        event.preventDefault();
        reject(new PilotError('The local proof worker failed.'));
      };
      worker.onmessageerror = () => reject(new PilotError('The local proof could not be received.'));
      const result = execution.result.serialize();
      signal.throwIfAborted();
      worker.postMessage({ txId, result }, [result.buffer]);
    });
  } finally {
    if (abort) signal.removeEventListener('abort', abort);
    if (!prepared) worker.terminate();
  }
}

/** Prove the existing execution off the UI thread, leaving its result owned by the session. */
export async function proveLocally(execution: TransactionExecution, signal: AbortSignal, prepared?: Worker): Promise<TransactionProof> {
  signal.throwIfAborted();
  assertLocalProvingAvailable();
  const txId = withNativeHandles(own => own(execution.id).toHex());
  let dispatched = false;
  try {
    // The callback argument is TransactionInputs in the native wire format. The bare browser
    // prover takes TransactionResult, so send the result of this same execution to the worker.
    const prover = TransactionProver.newCallbackProver(() => {
      if (dispatched) throw new PilotError('The local prover was already called for this execution.');
      dispatched = true;
      return proveInWorker(execution, txId, signal, prepared);
    });
    const proof = await execution.prove({ prover });
    try {
      signal.throwIfAborted();
      if (!dispatched || withNativeHandles(own => own(proof.proof.id()).toHex()) !== txId) {
        throw new PilotError('The local proof does not match the reviewed execution.');
      }
      return proof;
    } catch (error) {
      proof.proof.free?.();
      throw error;
    }
  } catch {
    signal.throwIfAborted();
    // The WASM error chain can contain execution details. Only surface the operation outcome.
    throw new PilotError('Local proving failed for this execution.');
  }
}
