import { useRef, useState, type FormEvent, type ReactNode } from 'react';
import type { FungibleAmount } from '@gotty/miden';
import { toTestnetAccountId } from '@gotty/miden/dapp';
import { formatAmount, validateAmount } from '@gotty/miden/miden/amount';

export function displayAsset(value: bigint, faucetId: string, tokenId: string) {
  const base = `${value} base ${value === 1n || value === -1n ? 'unit' : 'units'}`;
  return faucetId === tokenId ? `${formatAmount(value)} USDCx (${base})` : base;
}

export function FungibleAssetForm({ disabled, legend, children, button, submit }: {
  disabled: boolean; legend: string; children: ReactNode; button: string;
  submit(data: FormData, assets: FungibleAmount[]): void;
}) {
  const [lines, setLines] = useState([1, 2]);
  const next = useRef(3);
  const [error, setError] = useState('');
  function read(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    setError('');
    try {
      const assets = lines.map(id => {
        const input = String(data.get(`units-${id}`)).trim();
        if (!/^[0-9]{1,19}$/.test(input)) throw new Error('Enter each gross amount as a positive whole number of base units.');
        return { faucetId: toTestnetAccountId(String(data.get(`issuer-${id}`)).trim()), amount: validateAmount(BigInt(input)) };
      });
      if (new Set(assets.map(asset => asset.faucetId)).size !== assets.length) throw new Error('Use each asset issuer once.');
      submit(data, assets);
    } catch (failure) { setError(failure instanceof Error ? failure.message : 'Check the asset details.'); }
  }
  return <form className="claim-assets-form" onSubmit={read}><fieldset disabled={disabled}>
    <legend>{legend}</legend>{children}
    {lines.map((id, i) => <fieldset key={id}><legend>Asset {i + 1}</legend>
      <label>Asset issuer {i + 1}<input name={`issuer-${id}`} placeholder="0x… or mtst1…" autoComplete="off" spellCheck={false} required /></label>
      <label>Amount in base units {i + 1}<input name={`units-${id}`} inputMode="numeric" autoComplete="off" required /></label>
      {lines.length > 1 && <button type="button" className="secondary" onClick={() => setLines(lines.filter(row => row !== id))}>Remove asset {i + 1}</button>}
    </fieldset>)}
    <div className="actions">{lines.length < 16 && <button type="button" className="secondary" onClick={() => setLines([...lines, next.current++])}>Add asset</button>}
      <button>{button}</button></div>
  </fieldset>{error && <p role="alert">{error}</p>}</form>;
}

export function FungibleChanges({ review, tokenId }: {
  review: { kind: 'claim' | 'send'; assets: readonly FungibleAmount[]; fee: bigint; feeFaucetId: string }; tokenId: string;
}) {
  const feeOnly = review.fee > 0n && !review.assets.some(asset => asset.faucetId === review.feeFaucetId);
  const rows = feeOnly ? [...review.assets, { faucetId: review.feeFaucetId, amount: 0n }] : review.assets;
  return <table className="claim-assets"><caption>Balance changes by issuer</caption>
    <thead><tr><th scope="col">Issuer</th><th scope="col">{review.kind === 'claim' ? 'Gross credit' : 'Sent to recipient'}</th><th scope="col">Net balance change</th></tr></thead>
    <tbody>{rows.map(asset => <tr key={asset.faucetId}><th scope="row"><code>{asset.faucetId}</code></th>
      <td>{displayAsset(asset.amount, asset.faucetId, tokenId)}</td>
      <td>{displayAsset((review.kind === 'claim' ? asset.amount : -asset.amount) - (asset.faucetId === review.feeFaucetId ? review.fee : 0n), asset.faucetId, tokenId)}</td></tr>)}</tbody>
  </table>;
}
