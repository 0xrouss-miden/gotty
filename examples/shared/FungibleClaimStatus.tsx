import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { MidenSession, OperationHandle, OperationStatus } from '@gotty/miden';

const key = (wallet: string, accountId: string) => `gotty.example.fungible-claims.testnet.v1.${wallet.toLowerCase()}.${accountId}`;
const keys = new Set(['version', 'network', 'accountId', 'guardianCommitment', 'proposalId', 'nonce', 'scanFrom', 'approvalExpiresAt', 'txId', 'txExpiresAt']);
const word = (value: unknown) => typeof value === 'string' && /^0x[0-9a-f]{64}$/.test(value);
const block = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 0xffffffff;

function parseHandle(value: unknown, accountId: string): OperationHandle {
  if (!value || typeof value !== 'object') throw new Error('Choose an operation handle for this Miden account.');
  const handle = value as Partial<OperationHandle>;
  if (Object.keys(value).some(k => !keys.has(k)) || handle.version !== 1 || handle.network !== 'testnet' ||
      handle.accountId !== accountId || !word(handle.guardianCommitment) || !word(handle.proposalId) ||
      !Number.isSafeInteger(handle.nonce) || handle.nonce! < 1 || !block(handle.scanFrom) ||
      (handle.approvalExpiresAt !== undefined && !block(handle.approvalExpiresAt)) ||
      (handle.txId === undefined) !== (handle.txExpiresAt === undefined) ||
      (handle.txId !== undefined && (!word(handle.txId) || !block(handle.txExpiresAt)))) {
    throw new Error('Choose an operation handle for this Miden account.');
  }
  return handle as OperationHandle;
}

export function readClaimHandles(wallet: string, accountId: string): OperationHandle[] {
  const saved: unknown = JSON.parse(sessionStorage.getItem(key(wallet, accountId)) ?? '[]');
  if (!Array.isArray(saved)) throw new Error('The saved claim history is unreadable.');
  return saved.map(handle => parseHandle(handle, accountId));
}

export function mergeClaimHandle(handles: readonly OperationHandle[], handle: OperationHandle): OperationHandle[] {
  const previous = handles.find(item => item.proposalId === handle.proposalId);
  if (previous && (previous.accountId !== handle.accountId || previous.guardianCommitment !== handle.guardianCommitment ||
      previous.nonce !== handle.nonce || previous.scanFrom !== handle.scanFrom || previous.approvalExpiresAt !== handle.approvalExpiresAt ||
      (previous.txId && handle.txId && (previous.txId !== handle.txId || previous.txExpiresAt !== handle.txExpiresAt)))) {
    throw new Error('The operation handle conflicts with the saved proposal.');
  }
  return [previous?.txId && !handle.txId ? previous : handle, ...handles.filter(item => item.proposalId !== handle.proposalId)];
}

export function saveClaimHandles(wallet: string, accountId: string, handles: readonly OperationHandle[]) {
  sessionStorage.setItem(key(wallet, accountId), JSON.stringify(handles));
}

export function DownloadClaimHandle({ handle, children }: { handle: OperationHandle; children: ReactNode }) {
  return <a href={`data:application/json,${encodeURIComponent(JSON.stringify(handle))}`} download={`miden-operation-${handle.proposalId}.json`}>{children}</a>;
}

export function FungibleClaimStatus({ session, handles }: { session: MidenSession; handles: readonly OperationHandle[] }) {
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
  const visible = result && (file || selected?.proposalId === result.handle.proposalId) ? result : undefined;
  async function check() {
    const id = ++request.current;
    const active = () => request.current === id && !session.signal.aborted;
    setLoading(true);
    setError('');
    try {
      let handle = selected;
      if (file) {
        if (!file.size || file.size > 4096) throw new Error('Choose an operation handle JSON file of up to 4 KiB.');
        const incoming = parseHandle(JSON.parse(await file.text()), session.id);
        handle = mergeClaimHandle(handles, incoming)[0];
      }
      if (!handle || !active()) return;
      const status = await session.getOperationStatus(handle);
      if (!active()) return;
      if (status.status === 'confirmed') {
        if (status.receipt.proposalId !== handle.proposalId) throw new Error('The returned receipt belongs to a different proposal.');
        const exact = handle.txId && status.receipt.txId === handle.txId && status.receipt.block !== undefined;
        if (!exact) {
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
  return <section><details><summary>Track a private claim operation</summary>
    {selected && <><label>Saved proposal<select value={selected.proposalId} disabled={Boolean(file)} onChange={event => { reset(); setChoice(event.target.value); }}>
      {handles.map(handle => <option value={handle.proposalId} key={handle.proposalId}>{handle.proposalId}</option>)}</select></label>
      {!file && <><DownloadClaimHandle handle={selected}>Download operation handle</DownloadClaimHandle>
        {selected.txId && <p>Saved transaction ID <code>{selected.txId}</code></p>}</>}</>}
    <label>Operation handle from another device<input type="file" accept=".json,application/json" onChange={event => { reset(); setFile(event.target.files?.[0]); }} /></label>
    <p>Use your saved order to match this proposal to its refund. Guardian and Miden RPC can verify any operation handle for this account. The handle contains no private note or asset amounts.</p>
    <button className="secondary" disabled={loading || (!selected && !file)} onClick={() => void check()}>Check claim operation status</button>
    {error && <p role="alert">{error}</p>}
    {visible && <p role="status">Proposal <code>{visible.handle.proposalId}</code>{' '}
      {visible.status.status === 'confirmed' ? visible.status.receipt.block === undefined ? 'confirmed by Guardian.' :
        <>included in block {visible.status.receipt.block}. <a href={`https://testnet.midenscan.com/tx/${visible.status.receipt.txId}`} target="_blank" rel="noreferrer">View transaction</a></>
        : `status: ${visible.status.status}.`}</p>}
  </details></section>;
}
