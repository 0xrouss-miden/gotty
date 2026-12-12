import { useEffect, useState } from 'react';
import { PilotError, type MidenSession, type OperationHandle, type OperationStatus, type ProvingMode } from '@gotty/miden';
import { CandidateRecovery } from '../../../examples/shared/CandidateRecovery.tsx';
import { DownloadOperationHandle } from '../../../examples/shared/DownloadOperationHandle.tsx';
import { parseOperationHandle } from '@gotty/miden/operations';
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

async function checkSaved(wallet: MidenSession<ProvingMode>, signal: AbortSignal) {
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
      try { results.push({ operation, result: await wallet.getOperationStatus(operation) }); }
      catch { signal.throwIfAborted(); incomplete = true; results.push({ operation, result: { status: 'unknown' } }); }
    }
    rows.push(results.find(({ result }) => result.status === 'confirmed' && result.receipt.txId) ??
      results.find(({ result }) => result.status === 'confirmed') ?? results.find(({ result }) => result.status === 'pending') ??
      results.find(({ result }) => result.status === 'unknown') ?? results.find(({ result }) => result.status === 'replaced') ?? results[0]);
  }
  return { rows, incomplete };
}

export function SavedOperations({ wallet, evmAddress, busy, runOwnerAction }: {
  wallet: MidenSession<ProvingMode>; evmAddress: string; busy: boolean; runOwnerAction: (action: () => Promise<void>) => Promise<void>;
}) {
  const [selected, setSelected] = useState<{ operation: OperationHandle; revision: number }>();
  const [rows, setRows] = useState<Row[]>([]);
  const [error, setError] = useState(false);
  useEffect(() => {
    if (busy) return;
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
          const checked = await checkSaved(wallet, signal);
          if (!signal.aborted) { setRows(checked.rows); setError(checked.incomplete); }
        } catch { if (!signal.aborted) setError(true); }
      } while (again && !signal.aborted);
      reading = false;
    }
    const requestCheck = () => void check();
    requestCheck();
    window.addEventListener('focus', requestCheck, { signal });
    document.addEventListener('visibilitychange', requestCheck, { signal });
    window.addEventListener('storage', event => { if (!event.key || event.key.startsWith(prefix(wallet.id))) void check(); }, { signal });
    return () => life.abort();
  }, [wallet, busy]);
  return <>
    {(rows.length > 0 || error) && <section className="panel diagnostics"><h2>Saved operations on this device</h2>
    {error && <p role="alert">Could not check every saved operation. Select Refresh to try again.</p>}
    <ul className="list-plain">{rows.map(({ operation, result }) => <li key={operation.proposalId} className="activity-row">
      <div className="activity-text"><strong>{result.status === 'unknown' ? 'Outcome unknown' : result.status[0].toUpperCase() + result.status.slice(1)}</strong>
        <code title={operation.proposalId}>{operation.proposalId.slice(0, 12)}…{operation.proposalId.slice(-8)}</code></div>
      {['pending', 'unknown', 'expired'].includes(result.status) && <button type="button" className="secondary" disabled={busy}
        onClick={() => setSelected(previous => ({ operation, revision: (previous?.revision ?? 0) + 1 }))}>Select for candidate recovery</button>}
      <DownloadOperationHandle handle={operation} accountId={wallet.id}>Download operation handle</DownloadOperationHandle>
      {result.status === 'confirmed' && result.receipt.txId && <a href={`${explorerUrl}/tx/${result.receipt.txId}`} rel="noreferrer" target="_blank">View transaction</a>}
    </li>)}</ul>
    </section>}
    <CandidateRecovery key={selected?.revision ?? 0} wallet={evmAddress} session={wallet} operation={selected?.operation} disabled={busy} runOwnerAction={runOwnerAction} />
  </>;
}
