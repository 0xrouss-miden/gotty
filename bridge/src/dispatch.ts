import type { Address, Hex } from 'viem';
import { ArcRequestDeclined, BridgeError, isHash } from './arc.ts';
import type { FundingCall, FundingRecord, FundingSubmission } from './funding.ts';

export async function dispatch(transfer: FundingRecord, call: FundingCall, options: FundingSubmission,
  checkpoint: (hash?: Hex) => FundingRecord): Promise<FundingRecord> {
  options.signal.throwIfAborted();
  const reviewed = Object.freeze({ ...call });
  await options.prepareWallet(reviewed.from, options.signal, reviewed);
  return dispatchPrepared(transfer, reviewed, options, checkpoint);
}

type Host<T, C> = {
  signal: AbortSignal;
  save: (next: T, previous: T) => Promise<void>;
  send: (call: C, signal: AbortSignal, beforeBroadcast: (hash: Hex) => Promise<void>) => Promise<Hex>;
};

/** The same write barrier protects a local signer and a wallet that broadcasts
 * before returning a hash. Only a definite pre-dispatch failure releases it. */
export async function dispatchPrepared<T, C extends { from: Address }>(transfer: T, call: C,
  { signal, save, send }: Host<T, C>, checkpoint: (hash?: Hex) => T): Promise<T> {
  signal.throwIfAborted();
  const pending = checkpoint();
  await save(pending, transfer);
  if (signal.aborted) {
    await save(transfer, pending);
    signal.throwIfAborted();
  }
  let submitted: { hash: Hex; record: T } | undefined;
  async function recordHash(hash: Hex) {
    if (!isHash(hash)) throw new BridgeError('The wallet did not return a valid transaction hash.');
    if (submitted) {
      if (submitted.hash.toLowerCase() !== hash.toLowerCase()) throw new BridgeError('The transaction hash changed.');
      return submitted.record;
    }
    const record = checkpoint(hash);
    await save(record, pending);
    submitted = { hash, record };
    return record;
  }
  let result: Hex;
  try {
    result = await send(call, signal, async hash => { await recordHash(hash); });
  } catch (error) {
    if (!submitted && error instanceof ArcRequestDeclined) await save(transfer, pending);
    throw error;
  }
  // Even a late wallet reply belongs in the original account's journal.
  const record = await recordHash(result);
  signal.throwIfAborted();
  return record;
}
