import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import type { FungibleAmount, MidenSession, OperationStatus, PrivateFungibleSendDisclosure, PrivateFungibleSendReview, PrivateNonFungibleNoteFile, PrivateNonFungibleSendDisclosure, PrivateNonFungibleSendReview, PrivateSendReceipt, ProvingMode } from '@gotty/miden';
import { toTestnetAccountId } from '@gotty/miden/dapp';
import { ProverDetails } from './Proving';
import { displayAsset, FungibleAssetForm, FungibleChanges } from './FungibleAssetForm';
import { PieceFields } from './NonFungibleClaim';
import { Download } from './SwapMaker';
import { DownloadOperationHandle } from './DownloadOperationHandle';
import { focusHeading } from './SwapFill';
import { mergeSendBackup, readSenderBackup, savedSends, senderBackupBlob, type SavedSends, type SendBackup } from './fungibleSendBackup';

export function FungibleSendForm({ disabled, prepare }: { disabled: boolean; prepare(to: string, assets: FungibleAmount[]): void }) {
  return <section><details><summary>Send a private note with multiple assets</summary>
    <FungibleAssetForm disabled={disabled} legend="Recipient and assets" button="Review private asset send"
      submit={(data, assets) => prepare(toTestnetAccountId(String(data.get('recipient')).trim()), assets)}>
      <label>Recipient Miden address<input name="recipient" placeholder="mtst1… or 0x…" autoComplete="off" spellCheck={false} required /></label>
    </FungibleAssetForm>
  </details></section>;
}

export function PrivateSendConsent({ disclosure, tokenId, restoring, decide }: {
  disclosure: PrivateFungibleSendDisclosure<ProvingMode> | PrivateNonFungibleSendDisclosure<ProvingMode>; tokenId: string; restoring?: boolean; decide(accept: boolean): void;
}) {
  return <section aria-labelledby="private-send-consent">
    <h2 id="private-send-consent" tabIndex={-1} ref={focusHeading}>{restoring ? 'Recover a signed private transfer' : 'Share private transfer details'}</h2>
    <dl><dt>Sending account</dt><dd><code>{disclosure.accountId}</code></dd>
      <dt>Recipient</dt><dd><code>{disclosure.recipientId}</code></dd>
      {'asset' in disclosure ? <PieceFields asset={disclosure.asset} /> : disclosure.assets.map(asset => <Fragment key={asset.faucetId}>
        <dt>Asset to send</dt><dd>{displayAsset(asset.amount, asset.faucetId, tokenId)}<br /><code>{asset.faucetId}</code></dd>
      </Fragment>)}
      <dt>Guardian</dt><dd><code>{disclosure.guardian.url}</code> {restoring ? 'supplies the recorded signed proposal for verification.' : 'receives the full private note and signed transaction summary when you approve.'}</dd>
      <ProverDetails prover={disclosure.prover} />
      <dt>Miden RPC</dt><dd><code>{disclosure.rpc.url}</code> receives account and note queries and the proven transaction on submission.</dd>
      <dt>Validators</dt><dd>The validator set can decrypt the submitted transaction inputs.</dd></dl>
    <div className="actions"><button className="secondary" onClick={() => decide(false)}>Cancel</button>
      <button onClick={() => decide(true)}>{restoring ? 'Verify signed transfer' : 'Continue to transfer review'}</button></div>
  </section>;
}

export function PrivateSendTerms({ review, tokenId }: { review: PrivateFungibleSendReview | PrivateNonFungibleSendReview; tokenId: string }) {
  return <>
    <h2 id="operation-review-title" tabIndex={-1} ref={focusHeading}>{'asset' in review ? 'Review private non-fungible send' : 'Review private asset send'}</h2>
    <dl><dt>Sending account</dt><dd><code>{review.senderId}</code></dd>
      <dt>Recipient</dt><dd><code>{review.recipientId}</code></dd>
      <dt>Output note ID</dt><dd><code>{review.noteId}</code></dd>
      {'asset' in review && <PieceFields asset={review.asset} />}
      <dt>Network fee</dt><dd>{displayAsset(review.fee, review.feeFaucetId, tokenId)}<br /><code>{review.feeFaucetId}</code></dd>
      {review.expiresAt !== undefined && <><dt>Approval expires at block</dt><dd>{review.expiresAt}</dd></>}</dl>
    {'assets' in review ? <FungibleChanges review={review} tokenId={tokenId} />
      : <p>Funding moves this asset out of your vault. The recipient approves a separate claim to add it to theirs.</p>}
    <p>The wallet saves your private sender backup in this browser before requesting approval.</p>
  </>;
}

type ReadResult = { backup: SendBackup; status: OperationStatus['status']; receipt: PrivateSendReceipt | null };

function NonFungibleDeliveryOrder({ file }: { file: PrivateNonFungibleNoteFile }) {
  const order = useMemo(() => new Blob([JSON.stringify({
    noteId: file.noteId, recipientId: file.recipientId, expectedAsset: file.asset,
  }, null, 2)], { type: 'application/json' }), [file]);
  return <>
    <p><Download data={order} name={`delivery-order-${file.noteId}.json`}>Download delivery order JSON</Download></p>
    <p>Give the recipient the original note and the separate order through a private channel. They compare the issuer, key and value with their agreed order and approve their own claim.</p>
  </>;
}

function VerifySend({ session, backup, disabled, restore }: {
  session: MidenSession<ProvingMode>; backup: SendBackup; disabled: boolean; restore(backup: SendBackup): void;
}) {
  const [result, setResult] = useState<ReadResult>();
  const [recipient, setRecipient] = useState('');
  const [error, setError] = useState('');
  const [reading, setReading] = useState(false);
  const readingRef = useRef(false);
  const { operation, file } = backup;
  const senderCopy = useMemo(() => senderBackupBlob(backup), [backup]);
  const verified = result?.backup === backup ? result : undefined;
  const pendingApproval = !operation.txId && (!verified || verified.status === 'pending' || verified.status === 'unknown');
  async function check() {
    if (readingRef.current) return;
    readingRef.current = true;
    setReading(true); setError(''); setRecipient(''); setResult(undefined);
    try {
      const status = await session.getOperationStatus(operation);
      session.signal.throwIfAborted();
      if (status.status === 'confirmed' && status.receipt.proposalId !== operation.proposalId) throw new Error('The receipt belongs to a different proposal.');
      const receipt = status.status === 'confirmed' ? await session.getPrivateSendReceipt({ operation, file, signal: session.signal }) : null;
      session.signal.throwIfAborted();
      if (receipt && (receipt.noteId !== file.noteId || (operation.txId && receipt.txId !== operation.txId))) throw new Error('The receipt does not match the selected note.');
      setResult({ backup, status: status.status, receipt });
    } catch (failure) { if (!session.signal.aborted) setError(failure instanceof Error ? failure.message : 'The transfer status is unavailable.'); }
    finally { readingRef.current = false; setReading(false); }
  }
  let enteredId: string | undefined;
  if (recipient.trim()) {
    try { enteredId = toTestnetAccountId(recipient.trim()); } catch { /* Wait for a complete address. */ }
  }
  return <>
    <dl><dt>Recipient</dt><dd><code>{file.recipientId}</code></dd><dt>Note ID</dt><dd><code>{file.noteId}</code></dd>
      {'asset' in file ? <PieceFields asset={file.asset} /> : file.assets.map(asset => <Fragment key={asset.faucetId}><dt>Asset in note</dt><dd>{displayAsset(asset.amount, asset.faucetId, session.tokenId)}<br /><code>{asset.faucetId}</code></dd></Fragment>)}</dl>
    <p>The sender backup contains the private note and operation handle. Keep it private for recovery.</p>
    <Download data={senderCopy} name={`private-sender-${operation.proposalId}.json`}>Download private sender backup</Download>
    <p><DownloadOperationHandle handle={operation} accountId={session.id}>Download private send operation handle</DownloadOperationHandle></p>
    <div className="actions"><button disabled={disabled || reading} onClick={() => void check()}>Check funding receipt</button>
      {pendingApproval && operation.approvalExpiresAt !== undefined &&
        <button className="secondary" disabled={disabled || reading} onClick={() => restore(backup)}>Recover published approval</button>}</div>
    {pendingApproval && operation.approvalExpiresAt === undefined &&
      <p>This backup is missing the approval expiry. You can check funding here. To resume, load the original sender backup.</p>}
    {error && <p role="alert">{error}</p>}
    {verified && (verified.receipt ? <>
      <p role="status">Funding confirmed in block {verified.receipt.block}. <a href={`https://testnet.midenscan.com/tx/${verified.receipt.txId}`} target="_blank" rel="noreferrer">View funding transaction</a></p>
      <label>Confirm recipient Miden address<input value={recipient} onChange={event => setRecipient(event.target.value)} placeholder="mtst1… or 0x…" autoComplete="off" spellCheck={false} /></label>
      {enteredId && enteredId !== file.recipientId && <p role="alert">This address differs from the recipient on the funded note.</p>}
      {enteredId === file.recipientId && <>
        <Download data={file.bytes} name={`private-${file.noteId}.miden`}>Download private note for recipient</Download>
        {'asset' in file && <NonFungibleDeliveryOrder file={file} />}
      </>}
    </> : <p role="status">{verified.status === 'confirmed' ? 'Guardian confirmed the proposal. The funding receipt is not yet verified.' : `Funding status: ${verified.status}.`}</p>)}
  </>;
}

export function PrivateSendRecovery({ wallet, session, latest, disabled, restore }: {
  wallet: string; session: MidenSession<ProvingMode>; latest?: SendBackup; disabled: boolean; restore(backup: SendBackup): void;
}) {
  const [{ rows: sends, unavailable }, setSends] = useState<SavedSends>({ rows: [], unavailable: [] });
  const [retry, setRetry] = useState(0);
  const [choice, setChoice] = useState('');
  const [openedFile, setOpenedFile] = useState<File>();
  const [imported, setImported] = useState<SendBackup>();
  const [error, setError] = useState('');
  const importId = useRef(0);
  useEffect(() => {
    let open = true;
    void savedSends(wallet, session.id).then(({ rows, unavailable }) => {
      if (open) setSends({ rows: rows.sort((a, b) => b.operation.nonce - a.operation.nonce), unavailable });
    });
    return () => { open = false; };
  }, [wallet, session, latest, retry]);
  const all = latest ? [latest, ...sends.filter(saved => saved.operation.proposalId !== latest.operation.proposalId)] : sends;
  const known = imported && all.find(saved => saved.operation.proposalId === imported.operation.proposalId);
  const opened = useMemo(() => {
    if (!imported || !known) return { backup: imported };
    try { return { backup: mergeSendBackup(known, imported.operation, imported.file) }; }
    catch { return { error: 'This backup conflicts with the transfer already saved for that proposal.' }; }
  }, [imported, known]);
  const selected = openedFile ? opened.backup : all.find(saved => saved.operation.proposalId === choice) ?? all[0];
  async function importBackup(file?: File) {
    const id = ++importId.current;
    setOpenedFile(file); setImported(undefined); setError('');
    if (!file) return;
    try {
      const original = await readSenderBackup(file, session.id);
      if (id === importId.current && !session.signal.aborted) setImported(original);
    } catch (failure) { if (id === importId.current && !session.signal.aborted) setError(failure instanceof Error ? failure.message : 'The backup is unreadable.'); }
  }
  return <section><details><summary>Recover or deliver a private note</summary>
    {unavailable.length > 0 && <>
      <p role="status">{unavailable.length === 2 ? 'Saved sends are unavailable. You can open a private sender backup.'
        : `Saved ${unavailable[0]} sends are unavailable.`}</p>
      <button className="secondary" disabled={disabled} onClick={() => setRetry(value => value + 1)}>Retry saved sends</button>
    </>}
    {all.length > 0 && !openedFile && <label>Saved send<select disabled={disabled} value={selected?.operation.proposalId} onChange={event => setChoice(event.target.value)}>
      {all.map(saved => <option key={saved.operation.proposalId} value={saved.operation.proposalId}>{saved.operation.proposalId}</option>)}</select></label>}
    <label>Private sender backup from another device<input type="file" accept=".json,application/json" disabled={disabled}
      onChange={event => { void importBackup(event.currentTarget.files?.[0]); event.currentTarget.value = ''; }} /></label>
    {openedFile && <p>{openedFile.name} <button className="secondary" disabled={disabled} onClick={() => void importBackup()}>Close imported backup</button></p>}
    {(error || opened.error) && <p role="alert">{error || opened.error}</p>}
    {selected && <VerifySend key={selected.operation.proposalId} session={session} backup={selected} disabled={disabled} restore={restore} />}
  </details></section>;
}
