import { Fragment } from 'react';
import type { FungibleAmount, PrivateFungibleClaimDisclosure, PrivateFungibleClaimReview } from '@gotty/miden';
import { displayAsset as amount, FungibleAssetForm, FungibleChanges } from './FungibleAssetForm';
import { focusHeading } from './SwapFill';
import { DownloadClaimHandle } from './FungibleClaimStatus';

type ClaimInput = { file: File; noteId: string; expectedAssets: FungibleAmount[] };

export function FungibleClaimForm({ disabled, prepare }: { disabled: boolean; prepare(input: ClaimInput): void }) {
  function submit(data: FormData, expectedAssets: FungibleAmount[]) {
    const file = data.get('original');
    if (!(file instanceof File) || !file.size || file.size > 64 * 1024) throw new Error('Choose a nonempty private note file of up to 64 KiB.');
    const noteId = String(data.get('noteId')).trim().toLowerCase();
    if (!/^0x[0-9a-f]{64}$/.test(noteId)) throw new Error('Enter the original 32-byte note ID in hex.');
    prepare({ file, noteId, expectedAssets });
  }
  return <section><details><summary>Claim a private note with multiple assets</summary>
    <p>Choose the original note and enter the note ID, issuers and gross amounts from your order.</p>
    <FungibleAssetForm disabled={disabled} legend="Private note and order" button="Review private asset claim" submit={submit}>
      <label>Original private note<input type="file" name="original" accept=".miden,.note,application/octet-stream" required /></label>
      <label>Original note ID<input name="noteId" placeholder="0x…" autoComplete="off" spellCheck={false} required /></label>
    </FungibleAssetForm>
  </details></section>;
}

export function FungibleClaimConsent({ disclosure, tokenId, decide }: {
  disclosure: PrivateFungibleClaimDisclosure; tokenId: string; decide(accept: boolean): void;
}) {
  return <section aria-labelledby="fungible-claim-consent">
    <h2 id="fungible-claim-consent" tabIndex={-1} ref={focusHeading}>Share private claim details</h2>
    <p>Allow the wallet to verify this note and its order on testnet.</p>
    <dl><dt>Beneficiary</dt><dd><code>{disclosure.accountId}</code></dd>
      <dt>Input note ID</dt><dd><code>{disclosure.noteId}</code></dd>
      {disclosure.assets.map(asset => <Fragment key={asset.faucetId}>
        <dt>Expected credit</dt><dd>{amount(asset.amount, asset.faucetId, tokenId)}<br /><code>{asset.faucetId}</code></dd>
      </Fragment>)}
      <dt>Miden RPC</dt><dd><code>{disclosure.rpc.url}</code> receives the input note ID, sync queries and the proven transaction on submission.</dd>
      <dt>Guardian</dt><dd><code>{disclosure.guardian.url}</code> receives the full input note when you authorize a new proposal.</dd>
      <dt>Remote prover</dt><dd><code>{disclosure.prover.url}</code> receives the transaction witness if you authorize.</dd>
      <dt>Validators</dt><dd>The validator set can decrypt the submitted transaction inputs.</dd></dl>
    <div className="actions"><button className="secondary" onClick={() => decide(false)}>Cancel claim lookup</button>
      <button onClick={() => decide(true)}>Verify note and review claim</button></div>
  </section>;
}

export function FungibleClaimTerms({ review, tokenId }: { review: PrivateFungibleClaimReview; tokenId: string }) {
  return <>
    <h2 id="operation-review-title" tabIndex={-1} ref={focusHeading}>Review private asset claim</h2>
    <dl><dt>Verified sender</dt><dd><code>{review.senderId}</code></dd><dt>Beneficiary</dt><dd><code>{review.recipientId}</code></dd>
      <dt>Input note ID</dt><dd><code>{review.noteId}</code></dd>
      <dt>Network fee</dt><dd>{amount(review.fee, review.feeFaucetId, tokenId)}<br /><code>{review.feeFaucetId}</code></dd>
      {review.expiresAt !== undefined && <><dt>Approval expires at block</dt><dd>{review.expiresAt}</dd></>}</dl>
    <FungibleChanges review={review} tokenId={tokenId} />
    <p><DownloadClaimHandle handle={review.operation}>Save the operation handle before approval</DownloadClaimHandle></p>
  </>;
}
