import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { MidenSession, OperationHandle, OperationStatus, ProvingMode } from '@gotty/miden';
import { isIncludedReceipt, mergeOperationHandle, parseOperationHandle } from '@gotty/miden/operations';

const key = (wallet: string, accountId: string) => `gotty.example.fungible-claims.testnet.v1.${wallet.toLowerCase()}.${accountId}`;

export function readClaimHandles(wallet: string, accountId: string): OperationHandle[] {
  const saved: unknown = JSON.parse(sessionStorage.getItem(key(wallet, accountId)) ?? '[]');
  if (!Array.isArray(saved)) throw new Error('The saved claim history is unreadable.');
  return saved.map(handle => parseOperationHandle(handle, accountId));
}

export function mergeClaimHandle(handles: readonly OperationHandle[], handle: OperationHandle): OperationHandle[] {
  const previous = handles.find(item => item.proposalId === handle.proposalId);
  return [mergeOperationHandle(previous, handle), ...handles.filter(item => item.proposalId !== handle.proposalId)];
}

export function saveClaimHandles(wallet: string, accountId: string, handles: readonly OperationHandle[]) {
  sessionStorage.setItem(key(wallet, accountId), JSON.stringify(handles));
}

export function DownloadClaimHandle({ handle, children }: { handle: OperationHandle; children: ReactNode }) {
  return <a href={`data:application/json,${encodeURIComponent(JSON.stringify(handle))}`} download={`miden-operation-${handle.proposalId}.json`}>{children}</a>;
}

export function OperationTracker({ session, handles, ordinary = false, disabled }: {
  session: MidenSession<ProvingMode>; handles: readonly OperationHandle[]; ordinary?: boolean; disabled: boolean;
}) {
  const [choice, setChoice] = useState('');
  const [file, setFile] = useState<File>();
  const [result, setResult] = useState<{ handle: OperationHandle; status: OperationStatus }>();
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const request = useRef(0);
  useLayoutEffect(() => () => { request.current++; }, [session]);
  function reset() {
    request.current++;
    setResult(undefined);
    setError('');
    setLoading(false);
  }
  const selected = handles.find(item => item.proposalId === choice) ?? handles[0];
  const visible = result && (file || (selected?.proposalId === result.handle.proposalId && selected.txId === result.handle.txId)) ? result : undefined;
  async function check() {
    const id = ++request.current;
    const active = () => request.current === id && !session.signal.aborted;
    setLoading(true);
    setError('');
    try {
      let handle = selected;
      if (file) {
        if (!file.size || file.size > 4096) throw new Error('Choose an operation handle JSON file of up to 4 KiB.');
        const incoming = parseOperationHandle(JSON.parse(await file.text()), session.id);
        handle = mergeClaimHandle(handles, incoming)[0];
      }
      if (!handle || !active()) return;
      const status = await session.getOperationStatus(handle);
      if (!active()) return;
      if (status.status === 'confirmed') {
        if (status.receipt.proposalId !== handle.proposalId) throw new Error('The returned receipt belongs to a different proposal.');
        if (!isIncludedReceipt(handle, status.receipt)) {
          setResult(previous => previous?.handle.proposalId === handle.proposalId && previous.status.status === 'confirmed' ? previous :
            { handle, status: { status: 'confirmed', receipt: { proposalId: handle.proposalId } } });
          return;
        }
      }
      setResult(previous => previous?.handle.proposalId === handle.proposalId && previous.status.status === 'confirmed' && status.status !== 'confirmed'
        ? previous : { handle, status });
    } catch (failure) { if (active()) setError(failure instanceof Error ? failure.message : 'The operation status is unavailable.'); }
    finally { if (active()) setLoading(false); }
  }
  return <section><details><summary>{ordinary ? 'Track saved transfers and claims' : 'Track a private claim operation'}</summary>
    {selected && <><label>{ordinary ? 'Transfer or claim proposal' : 'Saved proposal'}<select value={selected.proposalId} disabled={Boolean(file)} onChange={event => { reset(); setChoice(event.target.value); }}>
      {handles.map(handle => <option value={handle.proposalId} key={handle.proposalId}>{handle.proposalId}</option>)}</select></label>
      {!file && <><DownloadClaimHandle handle={selected}>{ordinary ? 'Download transfer or claim handle' : 'Download operation handle'}</DownloadClaimHandle>
        {selected.txId && <p>Saved transaction ID <code>{selected.txId}</code></p>}</>}</>}
    <label>{ordinary ? 'Transfer or claim handle from another device' : 'Operation handle from another device'}<input type="file" accept=".json,application/json" onChange={event => { reset(); setFile(event.target.files?.[0]); }} /></label>
    <p>{ordinary ? 'After a lost reply, check the original operation before paying again. This check never requests a signature.'
      : 'Keep the original private note and its proposal ID with your order. Guardian and Miden RPC can check any operation handle for the selected account.'}</p>
    <button className="secondary" disabled={disabled || loading || (!selected && !file)} onClick={() => void check()}>{ordinary ? 'Check saved operation' : 'Check claim operation status'}</button>
    {error && <p role="alert">{error}</p>}
    {visible && <p role="status">Proposal <code>{visible.handle.proposalId}</code>{' '}
      {visible.status.status === 'confirmed' ? visible.status.receipt.block === undefined ? 'confirmed by Guardian. Inclusion is unverified. Check the original transaction and block before paying again.' :
        <>included in block {visible.status.receipt.block}. <a href={`https://testnet.midenscan.com/tx/${visible.status.receipt.txId}`} target="_blank" rel="noreferrer">View transaction</a></>
        : `status: ${visible.status.status}.`}
      {(visible.status.status === 'unknown' || visible.status.status === 'pending') &&
        (visible.handle.txId ? ' Check this transaction again. Keep the order open until you verify the receipt.'
          : ' No transaction ID was saved. Check the original wallet and the recipient’s records before approving another payment.')}</p>}
  </details></section>;
}
