import { useLayoutEffect, useRef, useState } from 'react';
import type { CandidateAbandonmentCheckpoint, CandidateAbandonmentStatus, ExpiredCandidateInspection, ExpiredCandidateReview, MidenSession, OperationHandle, ProvingMode } from '@gotty/miden';
import { candidateKey, parseCandidateCheckpoint, savedCandidates, saveCandidateCheckpoint, type SavedCandidate } from './candidateCheckpoint';
import { parseOperationHandle } from '@gotty/miden/operations';
import { DownloadOperationHandle } from './DownloadOperationHandle';
import './candidateRecovery.css';

type Recovery = {
  operation?: OperationHandle;
  checkpoint?: CandidateAbandonmentCheckpoint;
  inspection?: ExpiredCandidateInspection;
  acceptsDependentRisk?: boolean;
  status?: CandidateAbandonmentStatus;
  message?: string;
  unsavedAcknowledgement?: boolean;
};

type Props = {
  wallet: string;
  session: MidenSession<ProvingMode>;
  operation?: OperationHandle;
  canonicalNonce?: number;
  settledOperations?: readonly OperationHandle[];
  disabled?: boolean;
  savedOperations?: readonly OperationHandle[];
  runOwnerAction?(action: () => Promise<void>): Promise<void>;
};

function Evidence({ review }: { review: ExpiredCandidateReview }) {
  return <>
    <h3>Review the expired candidate</h3>
    <p>Miden RPC found no matching transaction in the signed interval. The observed chain tip was block {review.observedTip}.</p>
    <dl>
      <dt>Miden account</dt><dd><code>{review.accountId}</code></dd>
      <dt>Guardian commitment</dt><dd><code>{review.guardianCommitment}</code></dd>
      <dt>Proposal</dt><dd><code>{review.proposalId}</code></dd>
      <dt>Transaction</dt><dd><code>{review.txId}</code></dd>
      <dt>Account nonce</dt><dd>{review.nonce}</dd>
      <dt>Previous state commitment</dt><dd><code>{review.prevCommitment}</code></dd>
      <dt>Candidate state commitment</dt><dd><code>{review.newCommitment}</code></dd>
      <dt>Bound block</dt><dd>{review.boundBlock} · <code>{review.boundBlockCommitment}</code></dd>
      <dt>Approval expiry block</dt><dd>{review.approvalExpiresAt}</dd>
      <dt>Candidate recorded by Guardian</dt><dd>{review.candidateTimestamp}</dd>
      <dt>Queue at inspection</dt><dd>{review.acceptsSubmissions
        ? 'One candidate. Guardian was accepting additional submissions.'
        : 'One candidate. Guardian was closed to additional submissions.'}</dd>
    </dl>
    <p>Your owner signature asks Guardian to discard this candidate after quarantine. Another device could add a dependent operation
      before quarantine ends. Abandoning the candidate removes the state that operation was built on.</p>
  </>;
}

function Outcome({ result, target }: {
  result: Exclude<ExpiredCandidateInspection, { status: 'eligible' }> | CandidateAbandonmentStatus;
  target: CandidateAbandonmentCheckpoint | OperationHandle;
}) {
  switch (result.status) {
    case 'landed': {
      const { receipt } = result;
      if (receipt.proposalId !== target.proposalId || (target.txId && receipt.txId !== target.txId)) {
        return <p role="alert">The receipt could not be matched to the selected operation.</p>;
      }
      return <p role="status">This transaction landed in block {receipt.block}. Transaction <code>{receipt.txId}</code>.{' '}
        <a href={`https://testnet.midenscan.com/tx/${receipt.txId}`} target="_blank" rel="noreferrer">View transaction receipt</a></p>;
    }
    case 'notExpired': return <p role="status">The approval expires at block {result.approvalExpiresAt}. The observed chain tip is {result.observedTip}.</p>;
    case 'waiting': return <p role="status">Guardian acknowledged the request and is checking the candidate during quarantine.</p>;
    case 'requestUnconfirmed': return <p role="status">Guardian’s receipt of the request is unconfirmed. The candidate is still present.</p>;
    case 'abandoned': return <p role="status">Guardian confirmed abandonment of this exact candidate.</p>;
    case 'replaced': return <p role="status">A different transaction landed at this nonce and replaced the selected proposal.</p>;
    case 'retained': return <p role="status">Guardian retained the candidate for reconciliation. Inclusion on Miden remains uncertain. Check again before replacing the operation.</p>;
    case 'inconclusive': return <p role="status">The candidate’s outcome is inconclusive. {result.reason}</p>;
  }
}

const storageUnavailable = 'This browser could not read its saved checkpoints. You can import a checkpoint to check its status.';
const requestStage = 'Requesting candidate abandonment…';
const runDirectly = (action: () => Promise<void>) => action();

export function CandidateRecovery({ wallet, session, operation: journalOperation, canonicalNonce, settledOperations = [],
  savedOperations = [], disabled = false, runOwnerAction = runDirectly }: Props) {
  const [view, setView] = useState<Recovery>({});
  const [saved, setSaved] = useState<SavedCandidate[]>([]);
  const [storageError, setStorageError] = useState(false);
  const [error, setError] = useState('');
  const [activity, setActivity] = useState('');
  const details = useRef<HTMLDetailsElement>(null);
  const work = useRef<AbortController | undefined>(undefined);
  const authorization = useRef<{ review: ExpiredCandidateReview; attempt: number } | undefined>(undefined);
  const journalSelection = journalOperation && JSON.stringify(journalOperation);

  useLayoutEffect(() => {
    let mounted = true;
    const reset = () => {
      work.current?.abort();
      authorization.current = undefined;
      setView({}); setError(''); setActivity(''); setSaved([]); setStorageError(false);
    };
    reset();
    if (journalSelection && !session.signal.aborted) {
      try {
        setView({ operation: parseOperationHandle(JSON.parse(journalSelection), session.id) });
        if (details.current) details.current.open = true;
      }
      catch { setError('Choose an operation handle for this Miden account.'); }
    }
    session.signal.addEventListener('abort', reset, { once: true });
    const active = () => mounted && !session.signal.aborted;
    void savedCandidates(wallet, session.id).then(rows => { if (active()) setSaved(rows); },
      () => { if (active()) setStorageError(true); });
    return () => { mounted = false; session.signal.removeEventListener('abort', reset); work.current?.abort(); authorization.current = undefined; };
  }, [wallet, session, journalSelection]);

  function begin(label: string) {
    work.current?.abort();
    authorization.current = undefined;
    const controller = new AbortController();
    work.current = controller;
    setActivity(label);
    setError('');
    return AbortSignal.any([controller.signal, session.signal]);
  }

  function failed(signal: AbortSignal, cause: unknown) {
    if (!signal.aborted) setError(cause instanceof Error ? cause.message : 'Candidate recovery is unavailable.');
  }

  async function openFile(file: File) {
    const signal = begin('Opening recovery file…');
    setView({});
    try {
      if (!file.size || file.size > 4096) throw new Error('Choose an operation handle or candidate checkpoint of up to 4 KiB.');
      const raw: unknown = JSON.parse(await file.text());
      signal.throwIfAborted();
      if (raw && typeof raw === 'object' && 'phase' in raw) setView({ checkpoint: parseCandidateCheckpoint(raw, session.id) });
      else setView({ operation: parseOperationHandle(raw, session.id) });
    } catch (cause) { failed(signal, cause); }
    finally { if (!signal.aborted) setActivity(''); }
  }

  async function inspect(operation: OperationHandle, previous?: CandidateAbandonmentCheckpoint) {
    const signal = begin('Inspecting candidate…');
    setView({ operation });
    try {
      const [records, inspection] = await Promise.all([
        savedCandidates(wallet, session.id).catch(() => undefined), session.inspectExpiredCandidate(operation, { signal }),
      ]);
      signal.throwIfAborted();
      setStorageError(!records);
      if (records) setSaved(records);
      if (inspection.status === 'eligible') {
        const key = candidateKey(inspection.review);
        if (previous && candidateKey(previous) !== key) throw new Error('The reviewed candidate changed. Inspect the original operation again.');
        const existing = records?.find(row => row.key === key);
        if (existing && !previous) {
          setView({ operation, checkpoint: existing.checkpoint, message: 'A request for this candidate already has a saved checkpoint. Check its status.' });
          return;
        }
        if (records) authorization.current = { review: inspection.review, attempt: existing?.attempt ?? 0 };
      }
      setView({ operation, inspection });
    } catch (cause) { failed(signal, cause); }
    finally { if (!signal.aborted) setActivity(''); }
  }

  async function request(operation: OperationHandle, review: ExpiredCandidateReview) {
    const approved = authorization.current;
    if (!approved || approved.review !== review || !view.acceptsDependentRisk || disabled || session.signal.aborted) return;
    const signal = begin(requestStage);
    setView({ operation });
    try {
      await runOwnerAction(async () => {
        signal.throwIfAborted();
        const result = await session.requestCandidateAbandonment(review, { acceptDependentOperationRisk: true, signal, saveCheckpoint: async (checkpoint, sdkSignal) => {
          const saving = AbortSignal.any([signal, sdkSignal]);
          if (candidateKey(checkpoint) !== candidateKey(review)) throw new Error('The checkpoint belongs to a different candidate.');
          const entry = await saveCandidateCheckpoint(wallet, checkpoint, approved.attempt, saving);
          if (saving.aborted) return;
          setSaved(rows => [entry, ...rows.filter(row => row.key !== entry.key)]);
          setView({ operation, checkpoint });
        } });
        signal.throwIfAborted();
        const message = result.status === 'requestUnknown' ? 'Guardian’s acknowledgement is unknown. Use the checkpoint to check its status.'
          : 'Guardian acknowledged the request. Check its status for the outcome.';
        setView({ operation, checkpoint: result.checkpoint, message, unsavedAcknowledgement: result.status === 'acknowledged' && !result.persisted });
      });
    } catch (cause) { failed(signal, cause); }
    finally { if (!signal.aborted) setActivity(''); }
  }

  async function follow(checkpoint: CandidateAbandonmentCheckpoint) {
    const signal = begin('Checking candidate status…');
    setView(previous => ({ ...previous, status: undefined, message: undefined }));
    try {
      const status = await session.getCandidateAbandonment(checkpoint, { signal });
      signal.throwIfAborted();
      setView(previous => ({ ...previous, status }));
    } catch (cause) { failed(signal, cause); }
    finally { if (!signal.aborted) setActivity(''); }
  }

  const { operation, checkpoint, inspection, status } = view;
  const target = checkpoint ?? operation;
  // These results depend on Guardian still being at the predecessor. A newer
  // account read or journal entry invalidates them without proving an outcome.
  const result = inspection?.status ?? status?.status;
  const stale = target && (result === 'eligible' || result === 'notExpired' || result === 'retained' ||
    result === 'waiting' || result === 'requestUnconfirmed') && (
    (canonicalNonce !== undefined && canonicalNonce >= target.nonce) ||
    settledOperations.some(handle => handle.accountId === target.accountId && handle.guardianCommitment === target.guardianCommitment &&
      handle.nonce === target.nonce && handle.proposalId === target.proposalId)
  );
  useLayoutEffect(() => {
    if (!stale) return;
    authorization.current = undefined;
    setView(previous => ({ ...previous, inspection: undefined, status: undefined, acceptsDependentRisk: undefined,
      message: 'The account has advanced. Check the candidate again for the latest result.' }));
  }, [stale]);

  const previousAcknowledgement = checkpoint && saved.find(row => row.key === candidateKey(checkpoint))?.previousAcknowledgement;
  const locked = disabled || Boolean(activity) || session.signal.aborted;
  const selecting = disabled || activity === requestStage || session.signal.aborted;
  return <section><details id="candidate-recovery" ref={details}><summary>Recover an expired Guardian candidate</summary>
    {savedOperations.length > 0 && <ul>{savedOperations.map(handle => <li key={handle.proposalId + (handle.txId ?? '')}>
      Proposal <code>{handle.proposalId}</code>{handle.txId && <> · Transaction <code>{handle.txId}</code></>}
      <div className="actions"><button type="button" className="secondary" disabled={selecting} onClick={() => {
        begin(''); setView({ operation: handle });
      }}>Select for candidate recovery</button>
        <DownloadOperationHandle handle={handle} accountId={session.id}>Download operation handle</DownloadOperationHandle></div>
    </li>)}</ul>}
    <label>Operation handle or candidate checkpoint<input type="file" accept=".json,application/json" disabled={selecting} onChange={event => {
      const file = event.currentTarget.files?.[0];
      event.currentTarget.value = '';
      if (file) void openFile(file);
    }} /></label>
    {saved.length > 0 && <label>Saved candidate checkpoint<select disabled={selecting} value={checkpoint ? candidateKey(checkpoint) : ''} onChange={event => {
      const entry = saved.find(row => row.key === event.target.value);
      begin(''); setView(entry ? { checkpoint: entry.checkpoint } : {});
    }}>
      <option value="">Choose a checkpoint</option>
      {saved.map(row => <option key={row.key} value={row.key}>{row.checkpoint.proposalId} · {row.checkpoint.candidateTimestamp}</option>)}
    </select></label>}
    {storageError && <p role="status">{storageUnavailable}</p>}
    {error && <p role="alert">{error}</p>}
    {activity && <p role="status">{activity}</p>}
    {target && <p>Selected proposal <code>{target.proposalId}</code></p>}
    {view.message && !status && <p role="status">{view.message}</p>}
    {operation && <DownloadOperationHandle handle={operation} accountId={session.id}>Download original operation handle</DownloadOperationHandle>}
    {operation && !checkpoint && inspection?.status !== 'eligible' && <>
      <p>Inspect the original operation with Guardian and Miden RPC. Requesting abandonment requires a separate owner signature.</p>
      <button className="secondary" disabled={locked} onClick={() => void inspect(operation)}>Inspect candidate</button>
    </>}
    {operation && inspection?.status === 'eligible' && <>
      <Evidence review={inspection.review} />
      {!storageError
        ? <><label className="candidate-consent"><input type="checkbox" disabled={locked} checked={view.acceptsDependentRisk === true}
          onChange={event => setView({ ...view, acceptsDependentRisk: event.currentTarget.checked })} />
          I accept that Guardian may retain or discard dependent operations.</label>
          <button disabled={locked || !view.acceptsDependentRisk} onClick={() => void request(operation, inspection.review)}>Request abandonment with owner wallet</button></>
        : <button className="secondary" disabled={locked} onClick={() => void inspect(operation)}>Inspect candidate again</button>}
    </>}
    {inspection && inspection.status !== 'eligible' && operation && <Outcome result={inspection} target={operation} />}
    {checkpoint && <>
      <p>Candidate transaction <code>{checkpoint.txId}</code>. {previousAcknowledgement && checkpoint.phase === 'prepared'
        ? 'This attempt has a pre-signature checkpoint.' : 'The checkpoint identifies the candidate for a fresh status check.'}</p>
      <div className="actions">
        <a href={`data:application/json,${encodeURIComponent(JSON.stringify(checkpoint))}`} download={`miden-abandonment-${checkpoint.proposalId}.json`}>Download candidate checkpoint</a>
        <button className="secondary" disabled={locked} onClick={() => void follow(checkpoint)}>Check candidate status</button>
      </div>
      {previousAcknowledgement && <p>Guardian acknowledged an earlier request for this candidate
        {previousAcknowledgement.abandonRequestedAt && <> at <time dateTime={previousAcknowledgement.abandonRequestedAt}>{previousAcknowledgement.abandonRequestedAt}</time></>}.
        {' '}<a href={`data:application/json,${encodeURIComponent(JSON.stringify(previousAcknowledgement))}`}
          download={`miden-abandonment-${checkpoint.proposalId}-previous-acknowledgement.json`}>Download previous acknowledgement</a></p>}
      {view.unsavedAcknowledgement && <p role="status">This browser could not save the acknowledgement. Download the updated checkpoint. The pre-signature checkpoint can also track this request.</p>}
      {status && <Outcome result={status} target={checkpoint} />}
      {status?.status === 'requestUnconfirmed' && (operation
        ? <button className="secondary" disabled={locked} onClick={() => void inspect(operation, checkpoint)}>Review candidate for a new request</button>
        : <p>To review a new owner request, import the original operation handle.</p>)}
    </>}
  </details></section>;
}
