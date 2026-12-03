import { useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import type { MidenSession, OperationHandle, OperationStatus, Progress, RecallableSendReview, RecallReview } from '@gotty/miden';
import { toTestnetAccountId } from '@gotty/miden/dapp';
import { formatAmount, parseAmount } from '@gotty/miden/miden/amount';
import { ApprovalPublicationError } from '@gotty/miden/miden/errors';
import { DownloadOperationHandle } from './DownloadOperationHandle';
import { mergeOperationHandle } from './operationHandle';
import { fundingRecord, importFundingRecord, savedFundingRecords, saveFundingRecord, type FundingRecord } from './recallablePaymentRecord';

type Review = RecallableSendReview | RecallReview;
type Held = { review: Review; funding: FundingRecord; latest: OperationHandle; signed: boolean };
type Props = { wallet: string; session: MidenSession; observedBlock?: number; disabled: boolean; onActiveChange(active: boolean): void };
const usdcx = (amount: bigint) => formatAmount(amount) + ' USDCx';
const progressText = { guardian: 'Checking Guardian…', recovery: 'Checking account…', signing: 'Waiting for your wallet…',
  proving: 'Proving the transaction…', submitting: 'Submitting to Miden…', confirming: 'Checking confirmation…' };

function Terms({ review }: { review: Review }) {
  return <>
    <h3>{review.kind === 'send' ? 'Review recallable payment' : 'Review sender recovery'}</h3>
    <dl>
      <dt>{review.kind === 'send' ? 'Sender' : 'Returns to'}</dt><dd><code>{review.senderId}</code></dd>
      <dt>Original recipient</dt><dd><code>{review.recipientId}</code></dd>
      <dt>Public note ID</dt><dd><code>{review.noteId}</code></dd>
      <dt>Amount</dt><dd>{usdcx(review.amount)}</dd>
      <dt>Native network fee</dt><dd>{usdcx(review.fee)}</dd>
      <dt>{review.kind === 'send' ? 'Total debit' : 'Net balance change'}</dt>
      <dd>{usdcx(review.kind === 'send' ? review.amount + review.fee : review.amount - review.fee)}</dd>
      <dt>USDCx issuer</dt><dd><code>{review.faucetId}</code></dd>
      <dt>Absolute reclaim block</dt><dd>{review.reclaimAtBlock}</dd>
      {review.kind === 'recall' && <><dt>Funding transaction</dt><dd><code>{review.funding.txId}</code> · block {review.funding.block}</dd></>}
    </dl>
    <p>The recipient, amount and reclaim block are public. The recipient can still claim after block {review.reclaimAtBlock}. From that block the sender can also recover the unspent note.
      The first transaction included on Miden consumes it.</p>
  </>;
}

export function RecallablePayments({ wallet, session, observedBlock, disabled, onActiveChange }: Props) {
  const lifetime = useRef<AbortController | undefined>(undefined);
  const held = useRef<Held | undefined>(undefined);
  const running = useRef(false);
  const [review, setReview] = useState<Review>();
  const [signed, setSigned] = useState(false);
  const [activity, setActivity] = useState('');
  const [error, setError] = useState('');
  const [readFailed, setReadFailed] = useState(false);
  const [rows, setRows] = useState<FundingRecord[]>([]);
  const [selected, setSelected] = useState<FundingRecord>();
  const [latest, setLatest] = useState<OperationHandle>();
  const [result, setResult] = useState<OperationStatus>();
  const [submitted, setSubmitted] = useState(false);

  useLayoutEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    const reset = () => {
      controller.abort();
      if (held.current) session.cancelReview(held.current.review.id);
      held.current = undefined; running.current = false; onActiveChange(false);
      setReview(undefined); setSigned(false); setActivity(''); setError(''); setReadFailed(false);
      setRows([]); setSelected(undefined); setLatest(undefined); setResult(undefined); setSubmitted(false);
    };
    if (session.signal.aborted) { reset(); return; }
    session.signal.addEventListener('abort', reset, { once: true });
    void savedFundingRecords(wallet, session.id).then(records => { if (!controller.signal.aborted) setRows(records); },
      () => { if (!controller.signal.aborted) setReadFailed(true); });
    return () => { session.signal.removeEventListener('abort', reset); reset(); };
  }, [wallet, session, onActiveChange]);

  function begin(message: string) {
    const signal = lifetime.current?.signal;
    if (!signal || signal.aborted || session.signal.aborted || running.current || disabled) return;
    running.current = true; onActiveChange(true); setError(''); setActivity(message);
    return signal;
  }
  function finish(signal: AbortSignal) {
    if (signal.aborted) return;
    running.current = false; setActivity(''); onActiveChange(Boolean(held.current));
  }
  function report(signal: AbortSignal, cause: unknown) {
    if (!signal.aborted) setError(cause instanceof Error ? cause.message : 'The payment could not be verified.');
  }
  function choose(record?: FundingRecord) {
    setSelected(record); setLatest(undefined); setResult(undefined); setSubmitted(false); setError('');
  }
  function cancel() {
    if (held.current) session.cancelReview(held.current.review.id);
    held.current = undefined; setReview(undefined); setSigned(false); onActiveChange(false);
  }

  async function importFile(file: File) {
    if (held.current) return;
    const signal = begin('Opening funding record…');
    if (!signal) return;
    choose();
    try {
      const record = await importFundingRecord(file, session.id);
      if (!signal.aborted) choose(record);
    } catch (cause) { report(signal, cause); }
    finally { finish(signal); }
  }

  async function prepare(event?: FormEvent<HTMLFormElement>) {
    event?.preventDefault();
    if (held.current) return;
    const form = event && new FormData(event.currentTarget);
    const signal = begin('Checking the public payment…');
    if (!signal) return;
    let prepared: Review | undefined;
    setResult(undefined); setLatest(undefined); setSubmitted(false);
    try {
      let original: FundingRecord;
      if (form) {
        setSelected(undefined);
        const to = String(form.get('recipient')).trim(), amount = parseAmount(String(form.get('amount')));
        const height = String(form.get('height'));
        if (!/^[1-9]\d*$/.test(height) || Number(height) > 0xffffffff) throw new Error('Enter an absolute Miden block number.');
        const reclaimAtBlock = Number(height);
        prepared = await session.prepareRecallableSend({ to, amount, reclaimAtBlock, signal });
        if (prepared.amount !== amount || prepared.reclaimAtBlock !== reclaimAtBlock ||
            prepared.recipientId !== toTestnetAccountId(to)) throw new Error('The reviewed payment differs from the entered terms.');
        original = fundingRecord(prepared.operation, prepared.noteId, session.id);
      } else {
        if (!selected) throw new Error('Select or import the original funding record.');
        original = selected;
        prepared = await session.prepareRecall({ operation: original.operation, noteId: original.noteId, signal });
        if (prepared.noteId !== original.noteId || (original.operation.txId && prepared.funding.txId !== original.operation.txId)) {
          throw new Error('The reviewed recovery differs from the original payment.');
        }
      }
      signal.throwIfAborted();
      if (prepared.visibility !== 'public' || prepared.senderId !== session.id || prepared.operation.accountId !== session.id ||
          prepared.operation.proposalId !== prepared.id || prepared.faucetId !== session.tokenId || prepared.feeFaucetId !== session.tokenId) {
        throw new Error('The review does not identify a public payment from this account in testnet USDCx.');
      }
      held.current = { review: prepared, funding: original, latest: prepared.operation, signed: false };
      setSelected(original); setReview(prepared); setSigned(false);
    } catch (cause) { if (prepared) session.cancelReview(prepared.id); report(signal, cause); }
    finally { finish(signal); }
  }

  async function authorize() {
    const current = held.current;
    if (!current) return;
    const signal = begin(current.signed ? 'Checking the retained approval…' : 'Authorizing the reviewed operation…');
    if (!signal) return;
    let authorizing = false;
    const progress: Progress = stage => { if (!signal.aborted) setActivity(progressText[stage]); };
    const persist = async (handle: OperationHandle, sdkSignal: AbortSignal) => {
      const saving = AbortSignal.any([signal, sdkSignal]);
      saving.throwIfAborted();
      current.latest = mergeOperationHandle(current.latest, handle);
      const original = current.review.kind === 'send' ? fundingRecord(current.latest, current.funding.noteId, session.id) : current.funding;
      const saved = await saveFundingRecord(wallet, original, saving);
      saving.throwIfAborted();
      current.funding = saved; setSelected(saved); setReadFailed(false);
      setRows(previous => [saved, ...previous.filter(row => row.operation.proposalId !== saved.operation.proposalId)]);
    };
    try {
      await persist(current.latest, signal);
      signal.throwIfAborted();
      authorizing = true;
      if (current.signed) await session.resumeSignedApproval(current.review.id, signal, progress, persist);
      else await session.authorize(current.review.id, signal, progress, persist);
      signal.throwIfAborted();
      setLatest(current.latest); setSubmitted(true); cancel();
    } catch (cause) {
      if (signal.aborted) return;
      if (cause instanceof ApprovalPublicationError && cause.proposalId === current.review.id) { current.signed = true; setSigned(true); return; }
      if (authorizing) { setLatest(current.latest); cancel(); report(signal, cause); }
      else setError('The browser could not save the funding record. Download it and try again when storage is available.');
    } finally { finish(signal); }
  }

  async function check(handle: OperationHandle) {
    const signal = begin('Checking operation status…');
    if (!signal) return;
    setResult(undefined);
    try {
      const status = await session.getOperationStatus(handle);
      signal.throwIfAborted();
      if (status.status === 'confirmed' && (status.receipt.proposalId !== handle.proposalId ||
          (handle.txId && handle.txId !== status.receipt.txId))) throw new Error('The receipt does not match this operation.');
      setResult(status);
    } catch (cause) { report(signal, cause); }
    finally { finish(signal); }
  }

  const locked = disabled || Boolean(activity) || session.signal.aborted;
  const tracked = latest ?? selected?.operation;
  const trackingRecovery = Boolean(latest && selected && latest.proposalId !== selected.operation.proposalId);
  return <section><details><summary>Recallable USDCx payments</summary>
    {review ? <><Terms review={review} />
      {signed && <p role="status">Guardian has not confirmed this approval. Resume with the signature held in this tab. Closing the review releases it.</p>}
      <div className="actions"><button type="button" disabled={locked} onClick={() => void authorize()}>{signed ? 'Resume signed approval' : 'Authorize with wallet'}</button>
        <button type="button" className="secondary" disabled={locked} onClick={cancel}>{signed ? 'Close signed review' : 'Cancel review'}</button></div>
    </> : <>
      <form onSubmit={event => void prepare(event)}>
        <label>Recipient Miden address<input name="recipient" placeholder="mtst1…" required disabled={locked} /></label>
        <label>Amount in USDCx<input name="amount" inputMode="decimal" required disabled={locked} /></label>
        <label>Absolute reclaim block<input name="height" inputMode="numeric" required disabled={locked} /></label>
        {observedBlock !== undefined && <p>Last synced Miden block {observedBlock}.</p>}
        <button disabled={locked}>Review recallable payment</button>
      </form>
      <h3>Recover a sent payment</h3>
      {rows.length > 0 && <label>Saved funding record<select disabled={locked} value={rows.some(row => row.operation.proposalId === selected?.operation.proposalId) ? selected?.operation.proposalId : ''}
        onChange={event => choose(rows.find(row => row.operation.proposalId === event.currentTarget.value))}>
        <option value="">Choose a payment</option>{rows.map(row => <option key={row.operation.proposalId} value={row.operation.proposalId}>{row.noteId}</option>)}
      </select></label>}
      {readFailed && <p role="status">The browser could not read saved payments. You can import the original funding record.</p>}
      <label>Import funding record<input type="file" accept=".json,application/json" disabled={locked} onChange={event => {
        const file = event.currentTarget.files?.[0]; event.currentTarget.value = ''; if (file) void importFile(file);
      }} /></label>
      {selected && <><p>Funding record note ID <code>{selected.noteId}</code></p>
        <button type="button" disabled={locked} onClick={() => void prepare()}>Review sender recovery</button></>}
    </>}
    {selected && <p><a href={`data:application/json,${encodeURIComponent(JSON.stringify(selected))}`} download={`miden-funding-${selected.noteId}.json`}>Download funding record</a></p>}
    {review?.kind === 'recall' && <DownloadOperationHandle handle={review.operation} accountId={session.id}>Download recovery operation handle</DownloadOperationHandle>}
    {!review && tracked && <div className="actions"><button type="button" className="secondary" disabled={locked} onClick={() => void check(tracked)}>
      {trackingRecovery ? 'Check sender recovery status' : 'Check funding status'}</button>
      {latest && <DownloadOperationHandle handle={latest} accountId={session.id}>{trackingRecovery ? 'Download recovery operation handle' : 'Download creation operation handle'}</DownloadOperationHandle>}</div>}
    {submitted && !result && <p role="status">Transaction submitted. Check the operation status for its receipt.</p>}
    {result && <p role="status">{result.status === 'confirmed' ? <>Confirmed{result.receipt.block !== undefined && <> in block {result.receipt.block}</>}.
      {result.receipt.txId && <> Transaction <code>{result.receipt.txId}</code>.</>}</> : `The operation status is ${result.status}.`}</p>}
    {activity && <p role="status">{activity}</p>}
    {error && <p role="alert">{error}</p>}
  </details></section>;
}
