import { useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import type { MidenSession, OperationHandle, OperationStatus, ProvingMode, RecallableSendReview, RecallReview } from '@gotty/miden';
import { toTestnetAccountId } from '@gotty/miden/dapp';
import { formatAmount, parseAmount } from '@gotty/miden/miden/amount';
import { approvalAttempt } from './approvalAttempt';
import { DownloadOperationHandle } from './DownloadOperationHandle';
import { mergeOperationHandle, parseOperationHandle } from '@gotty/miden/operations';
import { fundingRecord, importFundingRecord, mergeFunding, savedFundingRecords, savedRecoveryAttempts, type FundingRecord, type RecallJournal } from './recallablePaymentRecord';

type Review = RecallableSendReview | RecallReview;
type Held = { review: Review; funding: FundingRecord; latest: OperationHandle; signed: boolean };
type Props = {
  wallet: string;
  session: MidenSession<ProvingMode>;
  journal: RecallJournal;
  observedBlock?: number;
  disabled: boolean;
  canPrepare: boolean;
  onActiveChange(active: boolean): void;
};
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

type Checked = { operation: OperationHandle; status: OperationStatus };
function OperationResult({ operation, status }: Checked) {
  const proposal = <code>{operation.proposalId}</code>;
  if (status.status !== 'confirmed') return <p role="status">The selected proposal {proposal} is {status.status}.</p>;
  const { txId, block } = status.receipt;
  if (txId === undefined && block === undefined) {
    return <p role="status">Guardian confirms the selected proposal {proposal} is canonical. Miden inclusion remains unverified.</p>;
  }
  if (txId === undefined || block === undefined) {
    return <p role="status">The transaction receipt for proposal {proposal} is incomplete. Miden inclusion remains unverified.</p>;
  }
  return <p role="status">Miden included the selected transaction <code>{txId}</code> in block {block}. Proposal {proposal}.</p>;
}

export function RecallablePayments({ wallet, session, journal, observedBlock, disabled, canPrepare, onActiveChange }: Props) {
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
  const [savedChoice, setSavedChoice] = useState('');
  const [standalone, setStandalone] = useState<OperationHandle>();
  const [attempts, setAttempts] = useState<OperationHandle[]>([]);
  const [attemptReadFailed, setAttemptReadFailed] = useState(false);
  const [result, setResult] = useState<Checked>();
  const [submitted, setSubmitted] = useState(false);

  useLayoutEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    const reset = () => {
      controller.abort();
      if (held.current) session.cancelReview(held.current.review.id);
      held.current = undefined; running.current = false; onActiveChange(false);
      setReview(undefined); setSigned(false); setActivity(''); setError(''); setReadFailed(false);
      setRows([]); setSelected(undefined); setSavedChoice(''); setStandalone(undefined); setAttempts([]); setAttemptReadFailed(false); setResult(undefined); setSubmitted(false);
    };
    if (session.signal.aborted) { reset(); return; }
    session.signal.addEventListener('abort', reset, { once: true });
    void savedFundingRecords(wallet, session.id).then(records => { if (!controller.signal.aborted) setRows(records); },
      () => { if (!controller.signal.aborted) setReadFailed(true); });
    return () => { session.signal.removeEventListener('abort', reset); reset(); };
  }, [wallet, session, onActiveChange]);

  useLayoutEffect(() => {
    let active = true;
    setAttempts([]); setAttemptReadFailed(false);
    if (selected && !session.signal.aborted) {
      void savedRecoveryAttempts(wallet, selected).then(handles => { if (active && !session.signal.aborted) setAttempts(handles); },
        () => { if (active && !session.signal.aborted) setAttemptReadFailed(true); });
    }
    return () => { active = false; };
  }, [selected, session, wallet]);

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
  function choose(record?: FundingRecord, handle?: OperationHandle) {
    setSelected(record); setSavedChoice(''); setStandalone(handle); setResult(undefined); setSubmitted(false); setError('');
  }
  async function selectSaved(proposalId: string) {
    if (held.current) return;
    const previous = rows.find(row => row.operation.proposalId === proposalId);
    if (!previous) { choose(); return; }
    const signal = begin('Reading the saved funding record…');
    if (!signal) return;
    choose();
    try {
      const current = await savedFundingRecords(wallet, session.id);
      signal.throwIfAborted();
      const match = current.find(row => row.operation.proposalId === proposalId);
      setRows(current); setReadFailed(false);
      if (!match) throw new Error('The selected funding record is no longer saved in this browser.');
      choose(mergeFunding(previous, match)); setSavedChoice(proposalId);
    } catch (cause) { report(signal, cause); }
    finally { finish(signal); }
  }
  function cancel() {
    if (held.current) session.cancelReview(held.current.review.id);
    held.current = undefined; setReview(undefined); setSigned(false); onActiveChange(false);
  }

  async function importFile(file: File, kind: 'funding' | 'operation') {
    if (held.current) return;
    const signal = begin('Opening recovery file…');
    if (!signal) return;
    choose();
    try {
      if (kind === 'operation') {
        if (!file.size || file.size > 4096) throw new Error('Choose an operation handle of up to 4 KiB.');
        const handle = parseOperationHandle(JSON.parse(await file.text()), session.id);
        if (!signal.aborted) choose(undefined, handle);
      } else {
        const record = await importFundingRecord(file, session.id);
        if (!signal.aborted) choose(record);
      }
    } catch (cause) { report(signal, cause); }
    finally { finish(signal); }
  }

  async function prepare(event?: FormEvent<HTMLFormElement>) {
    event?.preventDefault();
    if (held.current || !canPrepare) return;
    const form = event && new FormData(event.currentTarget);
    const signal = begin('Checking the public payment…');
    if (!signal) return;
    let prepared: Review | undefined;
    setResult(undefined); setStandalone(undefined); setSubmitted(false);
    try {
      let original: FundingRecord;
      if (form) {
        setSelected(undefined); setSavedChoice('');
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
    const { progress, retained } = approvalAttempt(session.signal, signal, stage => {
      if (!signal.aborted) setActivity(progressText[stage]);
    });
    const persist = async (handle: OperationHandle, sdkSignal: AbortSignal) => {
      const saving = AbortSignal.any([signal, sdkSignal]);
      saving.throwIfAborted();
      const expected = mergeOperationHandle(current.latest, parseOperationHandle(handle, session.id));
      const saved = await journal.update(expected, saving);
      saving.throwIfAborted();
      if (!saved) throw new Error('The reviewed operation has no funding record.');
      current.latest = saved.attempt ?? saved.funding.operation;
      current.funding = saved.funding;
      setSelected(previous => {
        if (!previous || previous.noteId !== saved.funding.noteId ||
            previous.operation.proposalId !== saved.funding.operation.proposalId) return previous;
        // A proof retry may finish after a new import. Keep the selected record's evidence.
        try { return mergeFunding(previous, saved.funding); }
        catch { return previous; }
      });
      if (held.current === current) setSavedChoice(saved.funding.operation.proposalId);
      setReadFailed(false);
      setRows(previous => [saved.funding, ...previous.filter(row => row.operation.proposalId !== saved.funding.operation.proposalId)]);
    };
    try {
      journal.track(current.funding, current.review);
      await persist(current.latest, signal);
      signal.throwIfAborted();
      authorizing = true;
      if (current.signed) await session.resumeSignedApproval(current.review.id, signal, progress, persist);
      else await session.authorize(current.review.id, signal, progress, persist);
      signal.throwIfAborted();
      setSubmitted(true); cancel();
    } catch (cause) {
      if (signal.aborted) return;
      const reason = authorizing && retained(cause, current.review.id, current.signed);
      if (reason) {
        current.signed = true; setSigned(true);
        if (reason === 'startup') report(signal, cause);
        return;
      }
      if (authorizing) { cancel(); report(signal, cause); }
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
      if (status.status === 'confirmed') {
        const { proposalId, txId, block } = status.receipt;
        if (proposalId !== handle.proposalId || (txId !== undefined && (!/^0x[0-9a-f]{64}$/.test(txId) || (handle.txId && handle.txId !== txId))) ||
            (block !== undefined && (!Number.isSafeInteger(block) || block < 0 || block > 0xffffffff))) {
          throw new Error('The receipt does not match this operation.');
        }
      }
      setResult({ operation: handle, status });
    } catch (cause) { report(signal, cause); }
    finally { finish(signal); }
  }

  const locked = disabled || Boolean(activity) || session.signal.aborted;
  // An outstanding payment check still permits importing and inspecting an existing record.
  const reviewDisabled = locked || !canPrepare;
  const tracked = standalone ?? selected?.operation;
  return <section><details><summary>Recallable USDCx payments</summary>
    {review ? <><Terms review={review} />
      {signed && <p role="status">Guardian has not confirmed this approval. Resume with the signature held in this tab. Closing the review releases it.</p>}
      <div className="actions"><button type="button" disabled={locked} onClick={() => void authorize()}>{signed ? 'Resume signed approval' : 'Authorize with wallet'}</button>
        <button type="button" className="secondary" disabled={locked} onClick={cancel}>{signed ? 'Close signed review' : 'Cancel review'}</button></div>
    </> : <>
      <form onSubmit={event => void prepare(event)}>
        <label>Recipient Miden address<input name="recipient" placeholder="mtst1…" required disabled={reviewDisabled} /></label>
        <label>Amount in USDCx<input name="amount" inputMode="decimal" required disabled={reviewDisabled} /></label>
        <label>Absolute reclaim block<input name="height" inputMode="numeric" required disabled={reviewDisabled} /></label>
        {observedBlock !== undefined && <p>Last synced Miden block {observedBlock}.</p>}
        <button disabled={reviewDisabled}>Review recallable payment</button>
      </form>
      <h3>Recover a sent payment</h3>
      {rows.length > 0 && <label>Saved funding record<select disabled={locked} value={savedChoice} onChange={event => void selectSaved(event.currentTarget.value)}>
        <option value="">Choose a payment</option>{rows.map(row => <option key={row.operation.proposalId} value={row.operation.proposalId}>{row.noteId}</option>)}
      </select></label>}
      {readFailed && <p role="status">The browser could not read saved payments. You can import the original funding record.</p>}
      <label>Import funding record<input type="file" accept=".json,application/json" disabled={locked} onChange={event => {
        const file = event.currentTarget.files?.[0]; event.currentTarget.value = ''; if (file) void importFile(file, 'funding');
      }} /></label>
      {selected && <><p>Funding record note ID <code>{selected.noteId}</code>. Review sender recovery to verify its funding. A payment credit requires the receipt of the operation that consumed the note.</p>
        <button type="button" disabled={reviewDisabled} onClick={() => void prepare()}>Review sender recovery</button></>}
    </>}
    {selected && <p><a href={`data:application/json,${encodeURIComponent(JSON.stringify(selected))}`} download={`miden-funding-${selected.noteId}.json`}>Download funding record</a></p>}
    {review?.kind === 'recall' && <DownloadOperationHandle handle={review.operation} accountId={session.id}>Download recovery operation handle</DownloadOperationHandle>}
    {!review && <>
      <label>Import operation handle<input type="file" accept=".json,application/json" disabled={locked} onChange={event => {
        const file = event.currentTarget.files?.[0]; event.currentTarget.value = ''; if (file) void importFile(file, 'operation');
      }} /></label>
      {tracked && <><p>Selected operation <code>{tracked.proposalId}</code>.</p>
        <div className="actions"><button type="button" className="secondary" disabled={locked} onClick={() => void check(tracked)}>Check operation status</button>
          <DownloadOperationHandle handle={tracked} accountId={session.id}>Download selected operation handle</DownloadOperationHandle></div></>}
      {attemptReadFailed && <p role="alert">The browser could not read the recovery attempts for this funding record.</p>}
      {attempts.length > 0 && <><h3>Sender recovery attempts</h3><ul aria-label="Sender recovery attempts">{attempts.map(handle => <li key={handle.proposalId}>
        <p>Recovery proposal <code>{handle.proposalId}</code>{handle.txId && <> · Expected transaction <code>{handle.txId}</code></>}</p>
        <div className="actions"><button type="button" className="secondary" disabled={locked} onClick={() => void check(handle)}>Check sender recovery status</button>
          <DownloadOperationHandle handle={handle} accountId={session.id}>Download recovery operation handle</DownloadOperationHandle></div>
      </li>)}</ul></>}
    </>}
    {submitted && !result && <p role="status">Transaction submitted. Check the operation status for its receipt.</p>}
    {result && <OperationResult {...result} />}
    {activity && <p role="status">{activity}</p>}
    {error && <p role="alert">{error}</p>}
  </details></section>;
}
