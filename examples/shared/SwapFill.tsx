import type { FormEvent } from 'react';
import type { ProvingMode, SwapFillDisclosure, SwapFillReview } from '@gotty/miden';
import { formatAmount } from '@gotty/miden/miden/amount';
import { ProverDetails } from './Proving';

type Asset = SwapFillReview['pay'];
export const focusHeading = (heading: HTMLHeadingElement | null) => { heading?.focus(); };

export function AssetAmount({ asset, tokenId }: { asset: Asset; tokenId: string }) {
  return <>{asset.faucetId === tokenId ? `${formatAmount(asset.amount)} USDCx` : `${asset.amount} base units`}
    <br /><code>{asset.faucetId}</code></>;
}

type TermsProps = { terms: SwapFillDisclosure<ProvingMode> | SwapFillReview; tokenId: string };

export function SwapAssetTerms({ terms, tokenId }: TermsProps) {
  return <>
    <dt>You pay</dt><dd><AssetAmount asset={terms.pay} tokenId={tokenId} /></dd>
    <dt>You receive</dt><dd><AssetAmount asset={terms.receive} tokenId={tokenId} /></dd>
    <dt>Offer note ID</dt><dd><code>{terms.noteId}</code></dd>
  </>;
}

function SwapTerms({ terms, tokenId, accountId }: TermsProps & { accountId: string }) {
  return <>
    <dt>Requesting site</dt><dd><code>{window.location.origin}</code></dd>
    <dt>Spending Miden account</dt><dd><code>{accountId}</code></dd>
    <SwapAssetTerms terms={terms} tokenId={tokenId} />
  </>;
}

export function SwapOfferForm({ disabled, prepare }: { disabled: boolean; prepare(noteId: string, file: File): void }) {
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const file = data.get('swapFile');
    if (file instanceof File) prepare(String(data.get('swapNoteId')).trim(), file);
  }
  return <section aria-labelledby="swap-offer-title">
    <h2 id="swap-offer-title">Accept a private swap offer</h2>
    <form onSubmit={submit}>
      <label>Private SWAP note file<input type="file" name="swapFile" accept=".miden,.note,application/octet-stream" disabled={disabled} required /></label>
      <label>Original SWAP note ID<input name="swapNoteId" placeholder="0x…" autoComplete="off" spellCheck={false} disabled={disabled} required /></label>
      <button disabled={disabled}>Review swap offer</button>
    </form>
  </section>;
}

export function SwapProviders({ disclosure }: { disclosure: SwapFillDisclosure<ProvingMode> }) {
  return <>
    <dt>Guardian</dt><dd><code>{disclosure.guardian.url}</code> receives the full private SWAP input note when you approve a new proposal.</dd>
    <ProverDetails prover={disclosure.prover} />
    <dt>Miden RPC</dt><dd><code>{disclosure.rpc.url}</code> looks up the input note ID, receives sync queries, and receives the proven transaction on submission.</dd>
    <dt>Validators</dt><dd>The validator set can decrypt the submitted transaction inputs.</dd>
  </>;
}

export function SwapConsent({ disclosure, tokenId, decide }: { disclosure: SwapFillDisclosure<ProvingMode>; tokenId: string; decide(accept: boolean): void }) {
  return <section aria-labelledby="swap-consent-title">
    <h2 id="swap-consent-title" tabIndex={-1} ref={focusHeading}>Share private swap details</h2>
    <p>These terms come from the selected file. The next review shows the verified offer and its network fee.</p>
    <dl><SwapTerms terms={disclosure} tokenId={tokenId} accountId={disclosure.accountId} />
      <SwapProviders disclosure={disclosure} />
    </dl>
    <div className="actions"><button className="secondary" onClick={() => decide(false)}>Cancel swap</button>
      <button onClick={() => decide(true)}>Continue to swap review</button></div>
  </section>;
}

export function SwapSettlement({ review, tokenId }: { review: SwapFillReview; tokenId: string }) {
  return <>
    <dt>Offer maker</dt><dd><code>{review.makerId}</code></dd>
    <dt>Private P2ID return to maker</dt><dd><code>{review.paybackNoteId}</code></dd>
    <dt>Network fee</dt><dd><AssetAmount asset={{ faucetId: review.feeFaucetId, amount: review.fee }} tokenId={tokenId} /></dd>
    {review.expiresAt !== undefined && <><dt>Approval expires at block</dt><dd>{review.expiresAt}</dd></>}
  </>;
}

export function SwapReviewTerms({ review, tokenId }: { review: SwapFillReview; tokenId: string }) {
  return <>
    <h2 id="operation-review-title" tabIndex={-1} ref={focusHeading}>Review swap fill</h2>
    <dl>
      <SwapTerms terms={review} tokenId={tokenId} accountId={review.operation.accountId} />
      <SwapSettlement review={review} tokenId={tokenId} />
    </dl>
  </>;
}
