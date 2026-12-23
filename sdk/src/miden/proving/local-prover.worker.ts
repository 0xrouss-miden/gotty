import { MidenClient, TransactionProver, TransactionResult, WebClient } from '@miden-sdk/miden-sdk/lazy';
import { nativeHandleScope } from '../native-handles.ts';

self.onmessage = async ({ data }: MessageEvent<'initialize' | { txId: string; result: Uint8Array }>) => {
  if (data === 'initialize') {
    try {
      await MidenClient.ready();
      self.postMessage('ready');
    } catch { self.postMessage(null); }
    return;
  }
  self.onmessage = null;
  const { own, close } = nativeHandleScope();
  try {
    await MidenClient.ready();
    // An explicit prover makes this bare WebClient a computation-only handle. Do not initialize
    // a wallet client or open its store in this realm.
    const client = own(new WebClient());
    const result = own(TransactionResult.deserialize(data.result));
    if (own(result.id()).toHex() !== data.txId) throw new Error();
    const proof = own(await client.proveTransaction(result, TransactionProver.newLocalProver()));
    if (own(proof.id()).toHex() !== data.txId) throw new Error();
    const bytes = proof.serialize();
    self.postMessage(bytes, { transfer: [bytes.buffer] });
  } catch {
    self.postMessage(null);
  } finally {
    close();
  }
};
