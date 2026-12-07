import { Fragment } from 'react';
import type { FungibleAmount, PrivateFungibleClaimDisclosure, PrivateFungibleClaimReview, PrivateNonFungibleClaimDisclosure, PrivateNonFungibleClaimReview, ProvingMode } from '@gotty/miden';
import { ProverDetails } from './Proving';
import { displayAsset as amount, FungibleAssetForm, FungibleChanges } from './FungibleAssetForm';
import { focusHeading } from './SwapFill';
import { DownloadClaimHandle } from './FungibleClaimStatus';
import { PieceFields } from './NonFungibleClaim';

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

export function PrivateAssetClaimConsent({ disclosure, tokenId, decide }: {
  disclosure: PrivateFungibleClaimDisclosure<ProvingMode> | PrivateNonFungibleClaimDisclosure<ProvingMode>; tokenId: string; decide(accept: boolean): void;
}) {
  return <section aria-labelledby="asset-claim-consent">
    <h2 id="asset-claim-consent" tabIndex={-1} ref={focusHeading}>Share private claim details</h2>
    <p>Allow the wallet to verify this note and its order on testnet.</p>
    <dl><dt>Beneficiary</dt><dd><code>{disclosure.accountId}</code></dd>
      <dt>Input note ID</dt><dd><code>{disclosure.noteId}</code></dd>
      {'asset' in disclosure ? <PieceFields asset={disclosure.asset} /> : disclosure.assets.map(asset => <Fragment key={asset.faucetId}>
        <dt>Expected credit</dt><dd>{amount(asset.amount, asset.faucetId, tokenId)}<br /><code>{asset.faucetId}</code></dd>
      </Fragment>)}
      <dt>Miden RPC</dt><dd><code>{disclosure.rpc.url}</code> receives the input note ID, a 16-bit nullifier prefix for the spent check, sync queries and the proven transaction on submission.</dd>
      <dt>Guardian</dt><dd><code>{disclosure.guardian.url}</code> receives the full input note when you authorize a new proposal.</dd>
      <ProverDetails prover={disclosure.prover} />
      <dt>Validators</dt><dd>The validator set can decrypt the submitted transaction inputs.</dd></dl>
    <div className="actions"><button className="secondary" onClick={() => decide(false)}>Cancel claim lookup</button>
      <button onClick={() => decide(true)}>Verify note and review claim</button></div>
  </section>;
}

export function PrivateAssetClaimTerms({ review, tokenId }: { review: PrivateFungibleClaimReview | PrivateNonFungibleClaimReview; tokenId: string }) {
  return <>
    <h2 id="operation-review-title" tabIndex={-1} ref={focusHeading}>{'asset' in review ? 'Review private non-fungible claim' : 'Review private asset claim'}</h2>
    <dl><dt>Verified sender</dt><dd><code>{review.senderId}</code></dd><dt>Beneficiary</dt><dd><code>{review.recipientId}</code></dd>
      <dt>Input note ID</dt><dd><code>{review.noteId}</code></dd>
      {'asset' in review && <PieceFields asset={review.asset} />}
      <dt>Network fee</dt><dd>{amount(review.fee, review.feeFaucetId, tokenId)}<br /><code>{review.feeFaucetId}</code></dd>
      {review.expiresAt !== undefined && <><dt>Approval expires at block</dt><dd>{review.expiresAt}</dd></>}</dl>
    {'assets' in review && <FungibleChanges review={review} tokenId={tokenId} />}
    <p><DownloadClaimHandle handle={review.operation}>Save the operation handle before approval</DownloadClaimHandle></p>
  </>;
}
