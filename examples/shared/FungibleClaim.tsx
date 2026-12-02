import { Fragment, useRef, useState, type FormEvent } from 'react';
import type { FungibleAmount, PrivateFungibleClaimDisclosure, PrivateFungibleClaimReview } from '@gotty/miden';
import { toTestnetAccountId } from '@gotty/miden/dapp';
import { formatAmount, validateAmount } from '@gotty/miden/miden/amount';
import { focusHeading } from './SwapFill';
import { DownloadClaimHandle } from './FungibleClaimStatus';

type ClaimInput = { file: File; noteId: string; expectedAssets: FungibleAmount[] };

export function FungibleClaimForm({ disabled, prepare }: { disabled: boolean; prepare(input: ClaimInput): void }) {
  const [lines, setLines] = useState([1, 2]);
  const next = useRef(3);
  const [error, setError] = useState('');
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    setError('');
    try {
      const file = data.get('original');
      if (!(file instanceof File) || !file.size || file.size > 64 * 1024) throw new Error('Choose a nonempty private note file of up to 64 KiB.');
      const noteId = String(data.get('noteId')).trim().toLowerCase();
      if (!/^0x[0-9a-f]{64}$/.test(noteId)) throw new Error('Enter the original 32-byte note ID in hex.');
      const expectedAssets = lines.map(id => {
        const input = String(data.get(`units-${id}`)).trim();
        if (!/^[0-9]{1,19}$/.test(input)) throw new Error('Enter each gross amount as a positive whole number of base units.');
        return { faucetId: toTestnetAccountId(String(data.get(`issuer-${id}`)).trim()), amount: validateAmount(BigInt(input)) };
      });
      if (new Set(expectedAssets.map(asset => asset.faucetId)).size !== expectedAssets.length) throw new Error('Use each asset issuer once.');
      prepare({ file, noteId, expectedAssets });
    } catch (failure) { setError(failure instanceof Error ? failure.message : 'Check the file and order details.'); }
  }
  return <section><details><summary>Claim a private note with multiple assets</summary>
    <p>Choose the original note and enter the note ID, issuers and gross amounts from your order.</p>
    <form className="claim-assets-form" onSubmit={submit}><fieldset disabled={disabled}>
      <legend>Private note and order</legend>
      <label>Original private note<input type="file" name="original" accept=".miden,.note,application/octet-stream" required /></label>
      <label>Original note ID<input name="noteId" placeholder="0x…" autoComplete="off" spellCheck={false} required /></label>
      {lines.map((id, i) => <fieldset key={id}><legend>Asset {i + 1}</legend>
        <label>Asset issuer {i + 1}<input name={`issuer-${id}`} placeholder="0x… or mtst1…" autoComplete="off" spellCheck={false} required /></label>
        <label>Amount in base units {i + 1}<input name={`units-${id}`} inputMode="numeric" autoComplete="off" required /></label>
        {lines.length > 1 && <button type="button" className="secondary" onClick={() => setLines(lines.filter(row => row !== id))}>Remove asset {i + 1}</button>}
      </fieldset>)}
      <div className="actions">{lines.length < 16 && <button type="button" className="secondary" onClick={() => setLines([...lines, next.current++])}>Add asset</button>}
        <button>Review private asset claim</button></div>
    </fieldset></form>{error && <p role="alert">{error}</p>}
  </details></section>;
}

function amount(value: bigint, faucetId: string, tokenId: string): string {
  return faucetId === tokenId ? `${formatAmount(value)} USDCx (${value} base units)` : `${value} base units`;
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
  const feeOnly = review.fee > 0n && !review.assets.some(asset => asset.faucetId === review.feeFaucetId);
  const rows = feeOnly ? [...review.assets, { faucetId: review.feeFaucetId, amount: 0n }] : review.assets;
  return <>
    <h2 id="operation-review-title" tabIndex={-1} ref={focusHeading}>Review private asset claim</h2>
    <dl><dt>Verified sender</dt><dd><code>{review.senderId}</code></dd><dt>Beneficiary</dt><dd><code>{review.recipientId}</code></dd>
      <dt>Input note ID</dt><dd><code>{review.noteId}</code></dd>
      <dt>Network fee</dt><dd>{amount(review.fee, review.feeFaucetId, tokenId)}<br /><code>{review.feeFaucetId}</code></dd>
      {review.expiresAt !== undefined && <><dt>Approval expires at block</dt><dd>{review.expiresAt}</dd></>}</dl>
    <table className="claim-assets"><caption>Balance changes by issuer</caption>
      <thead><tr><th scope="col">Issuer</th><th scope="col">Gross credit</th><th scope="col">Net balance change</th></tr></thead>
      <tbody>{rows.map(asset => <tr key={asset.faucetId}><th scope="row"><code>{asset.faucetId}</code></th>
        <td>{amount(asset.amount, asset.faucetId, tokenId)}</td>
        <td>{amount(asset.amount - (asset.faucetId === review.feeFaucetId ? review.fee : 0n), asset.faucetId, tokenId)}</td></tr>)}</tbody>
    </table>
    <p><DownloadClaimHandle handle={review.operation}>Save the operation handle before approval</DownloadClaimHandle></p>
  </>;
}
