import { useEffect, useMemo, useState } from 'react';
import { PilotError, type MidenSession, type OperationHandle, type OperationStatus, type ProvingMode, type Receipt } from '@gotty/miden';
import { pastApprovalWindow } from '../../../examples/shared/ApprovalWindow.tsx';
import { CandidateRecovery } from '../../../examples/shared/CandidateRecovery.tsx';
import { DownloadOperationHandle } from '../../../examples/shared/DownloadOperationHandle.tsx';
import { isIncludedReceipt, mergeOperationHandle, parseOperationHandle } from '@gotty/miden/operations';
import { explorerUrl } from '../config.ts';

const prefix = (id: string) => `gotty:operations/v1/${id}/`;

const storageKey = (handle: OperationHandle) => prefix(handle.accountId) +
  [handle.network, handle.guardianCommitment, handle.proposalId, handle.txId ?? 'review'].join('/');

export function saveOperation(handle: OperationHandle, signal: AbortSignal) {
  signal.throwIfAborted();
  try { localStorage.setItem(storageKey(handle), JSON.stringify(handle)); }
  catch { throw new PilotError('Unable to save the operation on this device. Check browser storage and try again.'); }
}

type Row = { operation: OperationHandle; result: OperationStatus };

/** Reuse the pre-broadcast checkpoint even if a reload interrupted the funding view. */
export function savedExecution(reservation: OperationHandle) {
  let result = reservation;
  const proposal = storageKey(reservation).slice(0, -'review'.length);
  for (const key of Object.keys(localStorage)) {
    if (!key.startsWith(proposal)) continue;
    const handle = parseOperationHandle(JSON.parse(localStorage.getItem(key)!), reservation.accountId);
    if (storageKey(handle) !== key) throw new PilotError('Invalid saved claim.');
    result = mergeOperationHandle(result, handle);
  }
  return result;
}

async function checkSaved(wallet: MidenSession<ProvingMode>, signal: AbortSignal, included: Map<string, Required<Receipt>>) {
  const proposals = new Map<string, OperationHandle[]>();
  let incomplete = false;
  for (const key of Object.keys(localStorage)) {
    if (!key.startsWith(prefix(wallet.id))) continue;
    const value = localStorage.getItem(key);
    if (!value) continue;
    try {
      const handle = parseOperationHandle(JSON.parse(value), wallet.id);
      if (storageKey(handle) !== key) throw new Error();
      const handles = proposals.get(handle.proposalId) ?? [];
      handles.push(handle);
      proposals.set(handle.proposalId, handles);
    } catch { incomplete = true; }
  }
  const rows: Row[] = [];
  for (const handles of proposals.values()) {
    const enriched = handles.filter(handle => handle.txId);
    const results: Row[] = [];
    for (const operation of enriched.length ? enriched : handles) {
      signal.throwIfAborted();
      try {
        // The parsed handle includes both expiry windows. Cache only exact receipts in this session.
        const key = JSON.stringify(operation);
        const receipt = included.get(key);
        const result = receipt ? { status: 'confirmed' as const, receipt } : await wallet.getOperationStatus(operation);
        signal.throwIfAborted();
        if (result.status === 'confirmed') {
          if (result.receipt.proposalId !== operation.proposalId) throw new Error('Unexpected receipt.');
          if (isIncludedReceipt(operation, result.receipt)) included.set(key, result.receipt);
          else {
            results.push({ operation, result: { status: 'confirmed', receipt: { proposalId: operation.proposalId } } });
            continue;
          }
        }
        results.push({ operation, result });
      }
      catch { signal.throwIfAborted(); incomplete = true; results.push({ operation, result: { status: 'unknown' } }); }
    }
    rows.push(results.find(({ result }) => result.status === 'confirmed' && result.receipt.txId) ??
      results.find(({ result }) => result.status === 'confirmed') ?? results.find(({ result }) => result.status === 'pending') ??
      results.find(({ result }) => result.status === 'unknown') ?? results.find(({ result }) => result.status === 'replaced') ?? results[0]);
  }
  return { rows, incomplete };
}

type Journal = Awaited<ReturnType<typeof checkSaved>>;

// Recheck when the account settles, without querying every operation on each block.
export function useSavedOperations(wallet: MidenSession<ProvingMode> | undefined, busy: boolean, pending?: boolean) {
  const [read, setRead] = useState<{ signal: AbortSignal; journal: Journal }>();
  const included = useMemo(() => new Map<string, Required<Receipt>>(), [wallet]);
  useEffect(() => {
    if (!wallet) { setRead(undefined); return; }
    if (busy) return;
    const session = wallet;
    const life = new AbortController();
    const signal = AbortSignal.any([life.signal, wallet.signal]);
    let reading = false, again = false;
    async function check() {
      if (document.visibilityState === 'hidden' || signal.aborted) return;
      if (reading) { again = true; return; }
      reading = true;
      do {
        again = false;
        try {
          const journal = await checkSaved(session, signal, included);
          if (!signal.aborted) setRead({ signal: session.signal, journal });
        } catch {
          if (!signal.aborted) setRead({ signal: session.signal, journal: { rows: [], incomplete: true } });
        }
      } while (again && !signal.aborted);
      reading = false;
    }
    const requestCheck = () => void check();
    requestCheck();
    window.addEventListener('focus', requestCheck, { signal });
    document.addEventListener('visibilitychange', requestCheck, { signal });
    window.addEventListener('storage', event => { if (!event.key || event.key.startsWith(prefix(wallet.id))) void check(); }, { signal });
    return () => life.abort();
  }, [wallet, busy, pending, included]);
  const journal = read && read.signal === wallet?.signal && !read.signal.aborted ? read.journal : { rows: [], incomplete: false };
  const pendingOperations = journal.rows.filter(row => row.result.status === 'pending').map(row => row.operation);
  return { ...journal, pendingOperations };
}

export function SavedOperations({ wallet, evmAddress, busy, runOwnerAction, journal, observedBlock, canonicalNonce }: {
  wallet: MidenSession<ProvingMode>; evmAddress: string; busy: boolean; runOwnerAction: (action: () => Promise<void>) => Promise<void>;
  journal: Journal; observedBlock?: number; canonicalNonce?: number;
}) {
  const [selected, setSelected] = useState<{ operation: OperationHandle; revision: number }>();
  const { rows, incomplete } = journal;
  const settled = rows.filter(({ result }) => result.status === 'confirmed' || result.status === 'replaced').map(row => row.operation);
  return <div id="saved-operations">
    {(rows.length > 0 || incomplete) && <section className="panel"><h2>Saved operations on this device</h2>
    {incomplete && <p role="alert">Could not check every saved operation. Select Refresh to try again.</p>}
    <ul className="list-plain">{rows.map(({ operation, result }) => <li key={operation.proposalId} className="activity-row saved-operation">
      <div className="activity-text"><strong>{result.status === 'unknown' ? 'Outcome unknown' : result.status[0].toUpperCase() + result.status.slice(1)}</strong>
        {result.status === 'confirmed' && <small>{result.receipt.block === undefined ? 'Guardian confirmed the proposal. Inclusion is unverified.' : `Included in block ${result.receipt.block}`}</small>}
        {result.status === 'unknown' && <small>{operation.txId
          ? 'Keep this order open. Refresh to check the original transaction and block before paying again.'
          : 'No transaction ID was saved. Check the original wallet and the recipient’s records before paying again.'}</small>}
        {result.status === 'pending' && pastApprovalWindow(operation.approvalExpiresAt, observedBlock) && <small>Approval window closed. Select this operation and inspect its status.</small>}
        <code title={operation.proposalId}>{operation.proposalId.slice(0, 12)}…{operation.proposalId.slice(-8)}</code></div>
      {['pending', 'unknown', 'expired'].includes(result.status) && <button type="button" className="secondary" disabled={busy}
        onClick={() => setSelected(previous => ({ operation, revision: (previous?.revision ?? 0) + 1 }))}>Select for candidate recovery</button>}
      <DownloadOperationHandle handle={operation} accountId={wallet.id}>Download operation handle</DownloadOperationHandle>
      {result.status === 'confirmed' && result.receipt.txId && <a href={`${explorerUrl}/tx/${result.receipt.txId}`} rel="noreferrer" target="_blank">View transaction</a>}
    </li>)}</ul>
    </section>}
    <CandidateRecovery key={selected?.revision ?? 0} wallet={evmAddress} session={wallet} operation={selected?.operation}
      canonicalNonce={canonicalNonce} settledOperations={settled} disabled={busy} runOwnerAction={runOwnerAction} />
  </div>;
}
