import { useEffect, useState } from 'react';
import { PilotError, type MidenSession, type OperationHandle, type OperationStatus } from '@gotty/miden';
import { explorerUrl } from '../config.ts';

const prefix = (id: string) => `gotty:operations/v1/${id}/`;

const storageKey = (handle: OperationHandle) => prefix(handle.accountId) +
  [handle.network, handle.guardianCommitment, handle.proposalId, handle.txId ?? 'review'].join('/');

export function saveOperation(handle: OperationHandle, signal: AbortSignal) {
  signal.throwIfAborted();
  try { localStorage.setItem(storageKey(handle), JSON.stringify(handle)); }
  catch { throw new PilotError('Unable to save the operation on this device. Check browser storage and try again.'); }
}

type Row = { id: string; result: OperationStatus };

async function checkSaved(wallet: MidenSession, signal: AbortSignal) {
  const proposals = new Map<string, OperationHandle[]>();
  let incomplete = false;
  for (const key of Object.keys(localStorage)) {
    if (!key.startsWith(prefix(wallet.id))) continue;
    const value = localStorage.getItem(key);
    if (!value) continue;
    try {
      const handle: OperationHandle = JSON.parse(value);
      if (handle.accountId !== wallet.id || typeof handle.proposalId !== 'string' || storageKey(handle) !== key) throw new Error();
      const handles = proposals.get(handle.proposalId) ?? [];
      handles.push(handle);
      proposals.set(handle.proposalId, handles);
    } catch { incomplete = true; }
  }
  const rows: Row[] = [];
  for (const [id, handles] of proposals) {
    const enriched = handles.filter(handle => handle.txId);
    const results: OperationStatus[] = [];
    for (const handle of enriched.length ? enriched : handles) {
      signal.throwIfAborted();
      try { results.push(await wallet.getOperationStatus(handle)); }
      catch { signal.throwIfAborted(); incomplete = true; results.push({ status: 'unknown' }); }
    }
    const result = results.find(item => item.status === 'confirmed' && item.receipt.txId) ??
      results.find(item => item.status === 'confirmed') ?? results.find(item => item.status === 'pending') ??
      results.find(item => item.status === 'unknown') ?? results.find(item => item.status === 'replaced') ?? results[0];
    rows.push({ id, result });
  }
  return { rows, incomplete };
}

export function SavedOperations({ wallet, busy }: { wallet: MidenSession; busy: boolean }) {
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
    void check();
    window.addEventListener('focus', check, { signal });
    document.addEventListener('visibilitychange', check, { signal });
    window.addEventListener('storage', event => { if (!event.key || event.key.startsWith(prefix(wallet.id))) void check(); }, { signal });
    return () => life.abort();
  }, [wallet, busy]);
  if (!rows.length && !error) return null;
  return <section className="panel diagnostics"><h2>Saved operations on this device</h2>
    {error && <p role="alert">Could not check every saved operation. Select Refresh to try again.</p>}
    <ul className="list-plain">{rows.map(({ id, result }) => <li key={id} className="activity-row">
      <div className="activity-text"><strong>{result.status === 'unknown' ? 'Outcome unknown' : result.status[0].toUpperCase() + result.status.slice(1)}</strong>
        <code title={id}>{id.slice(0, 12)}…{id.slice(-8)}</code></div>
      {result.status === 'confirmed' && result.receipt.txId && <a href={`${explorerUrl}/tx/${result.receipt.txId}`} rel="noreferrer" target="_blank">View transaction</a>}
    </li>)}</ul>
  </section>;
}
