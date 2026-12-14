import { TransactionResult, WebClient } from '@miden-sdk/miden-sdk';
// Vite must resolve the compiled worker and WASM from the installed consumer package.
import { proveLocally } from './node_modules/@gotty/miden/dist/miden/proving/local-prover.js';

let result, client, controller, completion;
const cancel = document.createElement('button');
cancel.textContent = 'Cancel local proof';
cancel.onclick = () => controller.abort(new Error('Fixture permission closed'));
document.body.append(cancel);

window.localProof = {
  prepare(bytes) {
    result = TransactionResult.deserialize(Uint8Array.fromBase64(bytes));
    client = new WebClient();
  },
  start() {
    controller = new AbortController();
    // The MockChain transaction was executed in Node. Rehydrate only its result and use
    // the same WASM proveTransaction entry as TransactionExecution.prove, without a store.
    const execution = {
      result, get id() { return result.id(); },
      async prove({ prover }) { return { proof: await client.proveTransaction(result, prover) }; },
    };
    completion = proveLocally(execution, controller.signal).then(({ proof }) => {
      const id = proof.id();
      try { return { txId: id.toHex() }; }
      finally { id.free(); proof.free(); }
    }, error => {
      if (controller.signal.aborted && error === controller.signal.reason) return { canceled: true };
      throw error;
    });
  },
  outcome: () => completion,
  close() { result.free(); client.free(); },
};
