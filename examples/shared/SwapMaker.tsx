import { useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import type { MidenSession, OperationStatus, ProvingMode, SwapAsset, SwapOfferDisclosure, SwapOfferFiles, SwapOfferReview } from '@gotty/miden';
import { ProverDetails } from './Proving';
import { AssetAmount, focusHeading } from './SwapFill';
import { sameBytes, type MakerBackup } from './swapBackup';

type ReturnOptions = Parameters<MidenSession<ProvingMode>['importSwapReturn']>[0];
export type ReturnDisclosure = Parameters<ReturnOptions['confirmDisclosure']>[0];
export type CheckedReturn = MakerBackup & {
  source: File;
  terms: ReturnDisclosure;
  result: Awaited<ReturnType<MidenSession<ProvingMode>['importSwapReturn']>>;
  verifiedCreation?: boolean;
};
export type BackupPrompt = { blob: Blob; noteId: string; decide(verified: boolean): void };

export function MakerForm({ tokenId, disabled, prepare }: {
  tokenId: string; disabled: boolean; prepare(offer: SwapAsset, request: SwapAsset): void;
}) {
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const leg = (name: string) => ({ faucetId: String(data.get(name + 'Faucet')).trim(), amount: BigInt(String(data.get(name + 'Amount'))) });
    prepare(leg('offer'), leg('request'));
  }
  return <section aria-labelledby="maker-title"><h2 id="maker-title">Create a private swap offer</h2>
    <form onSubmit={submit}>
      <label>Offered asset issuer<input name="offerFaucet" defaultValue={tokenId} autoComplete="off" disabled={disabled} required /></label>
      <label>Offered amount (base units)<input name="offerAmount" inputMode="numeric" pattern="[1-9][0-9]{0,19}" disabled={disabled} required /></label>
      <label>Requested asset issuer<input name="requestFaucet" autoComplete="off" disabled={disabled} required /></label>
      <label>Requested amount (base units)<input name="requestAmount" inputMode="numeric" pattern="[1-9][0-9]{0,19}" disabled={disabled} required /></label>
      <button disabled={disabled}>Review new offer</button>
    </form>
  </section>;
}

function MakerTerms({ account, offer, request, tokenId }: { account: string; offer: SwapAsset; request: SwapAsset; tokenId: string }) {
  return <><dt>Requesting site</dt><dd><code>{window.location.origin}</code></dd>
    <dt>Maker account</dt><dd><code>{account}</code></dd>
    <dt>You offer</dt><dd><AssetAmount asset={offer} tokenId={tokenId} /></dd>
    <dt>You request</dt><dd><AssetAmount asset={request} tokenId={tokenId} /></dd></>;
}

export function MakerConsent({ disclosure: d, tokenId, decide, restoring }: {
  disclosure: SwapOfferDisclosure<ProvingMode> | ReturnDisclosure; restoring?: boolean; tokenId: string; decide(allow: boolean): void;
}) {
  if (d.action === 'swap-return') return <section aria-labelledby="return-consent">
    <h2 id="return-consent" tabIndex={-1} ref={focusHeading}>Check this private return with Miden RPC?</h2>
    <dl><dt>Requesting site</dt><dd><code>{window.location.origin}</code></dd>
      <dt>Maker account</dt><dd><code>{d.accountId}</code></dd>
      <dt>Offer note ID</dt><dd><code>{d.noteId}</code></dd>
      <dt>Offered asset</dt><dd><AssetAmount asset={d.offeredAsset} tokenId={tokenId} /></dd>
      <dt>Expected return</dt><dd><AssetAmount asset={d.expectedAsset} tokenId={tokenId} /></dd>
      <dt>Miden RPC</dt><dd><code>{d.rpc.url}</code> receives the offer ID, its nullifier prefix, the return note tag and account sync queries.</dd></dl>
    <div className="actions"><button className="secondary" onClick={() => decide(false)}>Cancel lookup</button>
      <button onClick={() => decide(true)}>Allow return lookup</button></div>
  </section>;
  return <section aria-labelledby="maker-consent"><h2 id="maker-consent" tabIndex={-1} ref={focusHeading}>{restoring ? 'Restore the recorded maker approval?' : 'Share private offer details'}</h2>
    {restoring && <p>Check the terms from this backup against Guardian’s signed creation. You can review the verified offer before continuing.</p>}
    <dl><MakerTerms account={d.accountId} offer={d.offer} request={d.request} tokenId={tokenId} />
      <dt>Guardian</dt><dd><code>{d.guardian.url}</code> receives the full private offer and signed summary when you publish the approval.</dd>
      <ProverDetails prover={d.prover} />
      <dt>Miden RPC</dt><dd><code>{d.rpc.url}</code> receives account sync queries and the proven transaction.</dd>
      <dt>Validators</dt><dd>The validator set can decrypt submitted transaction inputs.</dd></dl>
    <div className="actions"><button className="secondary" onClick={() => decide(false)}>Cancel offer review</button>
      <button onClick={() => decide(true)}>Continue to offer review</button></div>
  </section>;
}

export function MakerReview({ review, tokenId }: { review: SwapOfferReview; tokenId: string }) {
  return <><h2 id="operation-review-title" tabIndex={-1} ref={focusHeading}>Review private offer creation</h2>
    <dl><MakerTerms account={review.makerId} offer={review.offer} request={review.request} tokenId={tokenId} />
      <dt>Offer note ID</dt><dd><code>{review.noteId}</code></dd>
      <dt>Network fee</dt><dd><AssetAmount asset={{ faucetId: review.feeFaucetId, amount: review.fee }} tokenId={tokenId} /></dd>
      <dt>Approval expires at block</dt><dd>{review.expiresAt}</dd></dl>
    <p>Once funded, the offer stays open until filled. Anyone with the offer file can fill it.</p>
  </>;
}

export function Download({ data, name, children }: { data: Uint8Array | Blob; name: string; children: string }) {
  const link = useRef<HTMLAnchorElement>(null);
  useLayoutEffect(() => {
    const url = URL.createObjectURL(data instanceof Blob ? data : new Blob([Uint8Array.from(data)], { type: 'application/octet-stream' }));
    link.current!.href = url;
    return () => URL.revokeObjectURL(url);
  }, [data]);
  return <a ref={link} download={name}>{children}</a>;
}

export function VerifyMakerBackup({ prompt }: { prompt: BackupPrompt }) {
  const [error, setError] = useState('');
  async function verify(file?: File) {
    if (!file) return;
    try {
      if (file.size === prompt.blob.size) {
        const [expected, actual] = await Promise.all([prompt.blob.arrayBuffer(), file.arrayBuffer()]);
        if (sameBytes(new Uint8Array(expected), new Uint8Array(actual))) { prompt.decide(true); return; }
      }
      setError('This file differs from the maker backup. Choose the copy you just saved.');
    } catch { setError('Could not read the selected file. Choose the saved backup again.'); }
  }
  return <section aria-labelledby="verify-maker-backup"><h2 id="verify-maker-backup" tabIndex={-1} ref={focusHeading}>Save your maker backup</h2>
    <p>Keep this file private. It contains the offer and the information needed to recover its return.
      Download it, then choose the saved copy before approving with your wallet.</p>
    <Download data={prompt.blob} name={`maker-${prompt.noteId}.json`}>Download maker backup</Download>
    <label>Verify saved maker backup<input type="file" accept=".json,application/json" onChange={event => {
      const file = event.currentTarget.files?.[0]; event.currentTarget.value = ''; void verify(file);
    }} /></label>
    {error && <p role="alert">{error}</p>}
    <button className="secondary" onClick={() => prompt.decide(false)}>Cancel backup</button>
  </section>;
}

type ShareableOffer = Pick<SwapOfferFiles, 'noteId' | 'offerFile'>;

export function ShareOffer({ files }: { files: ShareableOffer }) {
  return <div><p>Give the taker the offer file and this offer note ID<br /><code>{files.noteId}</code></p>
    <Download data={files.offerFile} name={`offer-${files.noteId}.miden`}>Download offer for taker</Download></div>;
}

export function MakerRecovery({ disabled, canClaim, tokenId, lookup, restore, claim, checked, share, creation, creationStatus, fileError, onSelect, claimedNoteId, verifyCreation }: {
  disabled: boolean; canClaim: boolean; tokenId: string; lookup(file: File): void; restore(file: File): void; claim(noteId: string, asset: SwapAsset): void;
  onSelect(file?: File): void; creation?: MakerBackup['operation']; fileError?: string;
  verifyCreation(checked: CheckedReturn): void; claimedNoteId?: string; checked?: CheckedReturn; share?: ShareableOffer; creationStatus?: { id: string; status: OperationStatus['status'] };
}) {
  const [file, setFile] = useState<File>();
  const result = checked?.result;
  const missingExpiry = creation && !creation.txId && creation.approvalExpiresAt === undefined;
  return <section aria-labelledby="recover-maker-title"><h2 id="recover-maker-title">Recover a private swap offer</h2>
    <label>Maker recovery file<input type="file" accept=".json,application/json" disabled={disabled}
      onChange={event => { const selected = event.currentTarget.files?.[0]; setFile(selected); onSelect(selected); }} /></label>
    {file && fileError && <p role="alert">Cannot restore this offer. {fileError}</p>}
    <div className="actions"><button disabled={disabled || !file} onClick={() => file && lookup(file)}>Check offer and return</button>
      {file && creation && <button className="secondary" disabled={disabled} onClick={() => restore(file)}>
        {creation.txId || missingExpiry ? 'Check creation status' : 'Restore signed creation'}
      </button>}</div>
    {missingExpiry && <p>This maker backup is missing the approval expiry. You can check creation status here. To resume, load the original maker backup.</p>}
    {creationStatus && <p role="status">Creation proposal <code>{creationStatus.id}</code> is {creationStatus.status}.</p>}
    {checked && result && <div><p>Checked offer <code>{checked.terms.noteId}</code></p>
      <dl><dt>Offered asset</dt><dd><AssetAmount asset={checked.terms.offeredAsset} tokenId={tokenId} /></dd>
        <dt>Expected return</dt><dd><AssetAmount asset={checked.terms.expectedAsset} tokenId={tokenId} /></dd></dl>
      {result.status === 'awaiting-offer' && <p role="status">The offer is awaiting inclusion.</p>}
      {result.status === 'awaiting-fill' && <><p role="status">The offer is funded and awaiting a fill.</p>
        {!share && <div><p>To share this file, allow a read from Guardian for maker <code>{checked.terms.accountId}</code> at nonce {checked.operation.nonce}. This app checks that proposal <code>{checked.operation.proposalId}</code> created the offer note.</p>
          <button disabled={disabled} onClick={() => verifyCreation(checked)}>Verify creation with Guardian</button></div>}</>}
      {result.status === 'unresolved' && <p role="status">The offer was spent in block {result.block}. Its exact return is still unresolved.</p>}
      {(result.status === 'imported' || result.status === 'consumed') && <div>
        <p role="status">{result.status === 'imported' ? result.noteId === claimedNoteId ? 'The return claim was confirmed' : 'Verified return ready to claim' : 'This return was already consumed'}.
          {' '}Return note <code>{result.noteId}</code></p>
        {result.status === 'imported' && result.noteId !== claimedNoteId && <button disabled={!canClaim} onClick={() => claim(result.noteId, checked.terms.expectedAsset)}>Review return claim</button>}
      </div>}
    </div>}
    {share && <ShareOffer files={share} />}
  </section>;
}
