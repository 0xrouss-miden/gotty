import type { Address, Hex } from 'viem';
import { WalletRequestDeclinedError, BridgeError } from './errors.ts';
import type { WalletSend } from './types.ts';
import { isTransactionHash } from './validation.ts';

type Host<T, C> = {
  signal: AbortSignal;
  save: (next: T, previous: T) => Promise<void>;
  send: WalletSend<C>;
};

/** One submission belongs to one wallet lifetime, even if the host reuses its options. */
export function captureSubmission<T, C>(host: Host<T, C> & {
  prepareWallet: (sender: Address, signal: AbortSignal, call: C) => Promise<void>;
}) {
  return {
    signal: host.signal,
    prepareWallet: host.prepareWallet.bind(host),
    save: host.save.bind(host),
    send: host.send.bind(host),
  };
}

/** The same write barrier protects a local signer and a wallet that broadcasts
 * before returning a hash. Only a definite pre-dispatch failure releases it. */
export async function dispatchPrepared<T, C extends { from: Address }>(transfer: T, call: C,
  { signal, save, send, recheck, checkDeadline }: Host<T, C> & {
    recheck?: () => Promise<void>;
    checkDeadline?: () => void;
  }, checkpoint: (hash?: Hex) => T): Promise<T> {
  function assertLive() {
    signal.throwIfAborted();
    checkDeadline?.();
  }
  function checkAfterSave() {
    assertLive();
    return recheck?.();
  }
  assertLive();
  const pending = checkpoint();
  await save(pending, transfer);
  try {
    await checkAfterSave();
    assertLive();
  } catch (error) {
    // Nothing has reached the signer yet.
    await save(transfer, pending);
    throw error;
  }
  let submitted: { hash: Hex; record: T; saving: Promise<void> } | undefined;
  async function recordHash(hash: Hex) {
    if (!isTransactionHash(hash)) throw new BridgeError('The wallet did not return a valid transaction hash.');
    if (!submitted) {
      const record = checkpoint(hash);
      submitted = { hash, record, saving: save(record, pending) };
    }
    if (submitted.hash.toLowerCase() !== hash.toLowerCase()) throw new BridgeError('The transaction hash changed.');
    await submitted.saving;
    return submitted.record;
  }
  async function beforeBroadcast(hash: Hex) {
    assertLive();
    await recordHash(hash);
    // Saving can outlast the quote, the selected wallet or a shared lock.
    await checkAfterSave();
    assertLive();
  }
  let result: Hex;
  try {
    result = await send(call, signal, beforeBroadcast, checkDeadline);
  } catch (error) {
    if (!submitted && error instanceof WalletRequestDeclinedError) await save(transfer, pending);
    throw error;
  }
  // Even a late wallet reply belongs in the original account's journal.
  const record = await recordHash(result);
  signal.throwIfAborted();
  return record;
}
