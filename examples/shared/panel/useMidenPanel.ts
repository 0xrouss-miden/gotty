import { useLayoutEffect, useRef, useState } from 'react';
import { connectMiden, type EvmWallet, type MidenSession, type OperationHandle, type ProvingMode } from '@gotty/miden';
import { createPaymentJournal } from '@gotty/miden/dapp';
import { PilotError } from '@gotty/miden/miden/errors';
import { parseOperationHandle } from '@gotty/miden/operations';
import { readClaimHandles } from '../FungibleClaimStatus';
import { createRecallJournal } from '../recallablePaymentRecord';
import { saveCheckpoint } from './checkpoints';
import { message, type Binding, type ConfirmDisclosure, type PanelReview, type View } from './state';
import { operationHandle, readSwap, type StoredSwap } from './swapCheckpoint';
import { readTransfers } from './transferCheckpoint';

export type HostWallet = {
  address: string;
  /** A stable ID for this user. On later visits, opening the account takes one signature. */
  profile: string;
  source: object | string;
  getWallet(lifetime: AbortController): Promise<EvmWallet>;
  disconnect(): Promise<void>;
};
export type Panel = ReturnType<typeof useMidenPanel>;

/**
 * Tie one Miden session to the wallet selected in the host. Every action receives the binding it started with,
 * and update() drops its result once the user has switched wallets or signed out.
 */
export function useMidenPanel({ address, profile, source, getWallet, disconnect }: HostWallet) {
  const binding = useRef<Binding | null>(null);
  const retainedHost = useRef<AbortController>(undefined);
  const chosenId = useRef<string>(undefined);
  const [view, setView] = useState<View>({});
  const [proving, setProving] = useState<ProvingMode>('remote');

  function releaseRetainedHost() {
    const host = retainedHost.current;
    retainedHost.current = undefined;
    host?.abort();
  }
  function release(keepRetainedHost = false) {
    const previous = binding.current;
    binding.current = null;
    if (!keepRetainedHost) releaseRetainedHost();
    previous?.lifetime.abort();
    void previous?.session?.close().catch(console.error);
  }
  useLayoutEffect(() => {
    chosenId.current = undefined;
    setView({});
    return release;
  }, [address, source]);

  function update(current: Binding, change: Partial<View>) {
    if (binding.current === current) setView(previous => binding.current === current ? { ...previous, ...change } : previous);
  }

  function rememberOperation(current: Binding, handle: OperationHandle) {
    let original: OperationHandle;
    try { original = parseOperationHandle(handle, current.session?.id ?? handle.accountId); }
    catch { return; }
    const previous = current.originalOperations ?? [];
    if (!original.txId && previous.some(item => item.proposalId === original.proposalId && item.txId)) return;
    current.originalOperations = [original, ...previous.filter(item => item.proposalId !== original.proposalId ||
      (item.txId && item.txId !== original.txId))];
    update(current, { originalOperations: current.originalOperations });
  }

  async function connect() {
    if (binding.current) return;
    const recallJournal = createRecallJournal(address);
    const current: Binding = { lifetime: new AbortController(), busy: true, recallJournal };
    const checkoutJournal = createPaymentJournal();
    const { signal } = current.lifetime;
    binding.current = current;
    function hostLost() {
      if (binding.current !== current && retainedHost.current !== current.lifetime) return;
      chosenId.current = undefined;
      release();
      setView({ error: 'The connected wallet changed or disconnected.' });
    }
    signal.addEventListener('abort', hostLost, { once: true });
    setView(previous => ({ ...previous, error: undefined, stage: 'Connecting to Miden…' }));
    try {
      const wallet = await getWallet(current.lifetime);
      signal.throwIfAborted();
      const session = await connectMiden({
        wallet, signal, proving, accountId: chosenId.current, reconnect: { profile },
        onOperationUpdate: (handle, operationSignal) => saveCheckpoint(handle, operationSignal,
          { address, current, recallJournal, checkoutJournal, update, rememberOperation }),
        selectAccount: (ids, selectionSignal) => new Promise<string>((resolve, reject) => {
          selectionSignal.throwIfAborted();
          const cancel = () => reject(selectionSignal.reason);
          selectionSignal.addEventListener('abort', cancel, { once: true });
          update(current, { picker: { ids, choose(id) {
            selectionSignal.removeEventListener('abort', cancel);
            update(current, { picker: undefined });
            resolve(id);
          } } });
        }),
      });
      if (binding.current !== current) { await session.close(); return; }
      releaseRetainedHost();
      current.session = session;
      chosenId.current = session.id;
      function ended() {
        if (binding.current !== current) return;
        const reason: unknown = session.signal.reason;
        // Guardian or the browser can end the Miden session while the host wallet stays connected.
        if (!(reason instanceof PilotError)) { hostLost(); return; }
        binding.current = null;
        current.session = undefined;
        // Keep listening to the host while its last successful balance is on screen.
        // The Miden session and its signing authority end immediately.
        retainedHost.current = current.lifetime;
        void session.close().catch(console.error);
        setView(previous => ({ snapshot: previous.snapshot, error: reason.message }));
      }
      if (session.signal.aborted) { ended(); return; }
      session.signal.addEventListener('abort', ended, { once: true });
      let saved: StoredSwap | undefined;
      try {
        current.transfers = await readTransfers(address, session.id);
        current.originalOperations = current.transfers;
        update(current, { transfers: current.transfers, originalOperations: current.originalOperations });
      } catch { update(current, { transferReadFailed: true }); }
      if (binding.current !== current) return;
      try { saved = readSwap(address, session.id); } catch { /* The account can open with an unavailable tab store. */ }
      try { current.claimHandles = readClaimHandles(address, session.id); } catch { /* Portable handles still work without tab storage. */ }
      if (saved) {
        current.payment = { handle: operationHandle(saved) };
        rememberOperation(current, current.payment.handle);
        current.swapProposalId = saved.proposalId;
        current.swapKind = saved.swapKind ?? 'swap-fill';
      }
      update(current, { session, checkoutJournal, claimHandles: current.claimHandles, snapshot: undefined, swapReceipt: undefined, swapRejected: saved?.locallyRejected,
        restoredSwap: saved ? 'saved' : undefined, swapKind: current.swapKind, stage: 'Reading your account…' });
      const snapshot = await session.refresh();
      update(current, { snapshot: saved ? { ...snapshot, receipt: undefined } : snapshot });
    } catch (error) {
      if (binding.current !== current) return;
      if (!current.session) {
        if (error instanceof DOMException && error.name === 'AbortError') { hostLost(); return; }
        release(true);
        setView(previous => ({ snapshot: previous.snapshot, error: message(error) }));
      } else {
        update(current, { error: message(error) });
      }
    } finally {
      current.busy = false;
      update(current, { stage: undefined });
    }
  }

  function cancelConnection() {
    chosenId.current = undefined;
    release();
    setView({});
  }

  async function run(stage: string, action: (session: MidenSession<ProvingMode>, current: Binding) => Promise<void>) {
    const current = binding.current;
    if (!current?.session || current.busy) return;
    current.busy = true;
    update(current, { stage, error: undefined });
    try { await action(current.session, current); }
    catch (error) { update(current, { error: message(error) }); }
    finally { current.busy = false; update(current, { stage: undefined }); }
  }
  function ask(current: Binding, signal: AbortSignal, show: (decide: (accept: boolean) => void) => Partial<View>, clear: Partial<View>) {
    signal.throwIfAborted();
    return new Promise<boolean>((resolve, reject) => {
      let settled = false;
      const aborted = () => { update(current, clear); reject(signal.reason); };
      signal.addEventListener('abort', aborted, { once: true });
      update(current, show(accept => {
        if (settled || signal.aborted || binding.current !== current) return;
        settled = true;
        signal.removeEventListener('abort', aborted);
        update(current, clear);
        resolve(accept);
      }));
    });
  }
  async function withDisclosure<T>(current: Binding, action: (confirm: ConfirmDisclosure) => Promise<T>, restoring = false): Promise<T | undefined> {
    let declined = false;
    try {
      return await action(async (disclosure, signal) => {
        const accepted = await ask(current, signal, decide => ({ consent: { disclosure, restoring, decide } }), { consent: undefined });
        declined = !accepted;
        return accepted;
      });
    } catch (error) {
      if (!declined) throw error;
    }
  }
  async function preparePrivateReview(current: Binding, prepare: (confirm: ConfirmDisclosure) => Promise<PanelReview>) {
    const review = await withDisclosure(current, prepare);
    if (review) update(current, { review });
  }

  async function leaveHost() {
    release();
    chosenId.current = undefined;
    const current: Binding = { lifetime: new AbortController(), busy: true };
    binding.current = current;
    setView({ leaving: true, stage: 'Disconnecting wallet…' });
    let error: string | undefined;
    try { await disconnect(); }
    catch (failure) { error = message(failure); }
    if (binding.current === current) { release(); setView({ error }); }
  }

  return {
    address, binding, chosenId, view, setView, proving, setProving, update, rememberOperation,
    connect, cancelConnection, leaveHost, run, ask, withDisclosure, preparePrivateReview,
  };
}
