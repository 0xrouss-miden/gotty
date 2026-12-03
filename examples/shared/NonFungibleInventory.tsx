import { useState, type FormEvent } from 'react';
import type { AccountSnapshot, NonFungibleAsset } from '@gotty/miden';
import { toTestnetAccountId } from '@gotty/miden/dapp';
import { testnetMidenName } from './midenName';

type PrepareSend = (to: string, asset: NonFungibleAsset) => void;

function SendAsset({ asset, prepare }: { asset: NonFungibleAsset; prepare: PrepareSend }) {
  const [error, setError] = useState('');
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    let recipientId: string;
    try { recipientId = toTestnetAccountId(String(data.get('recipient')).trim()); }
    catch { setError('Enter a Miden testnet address or 15-byte hex account ID.'); return; }
    const { issuerId, vaultKey, value } = asset;
    prepare(recipientId, { issuerId, vaultKey, value });
  }
  return <details name="send-one-vault-asset"><summary>Send this asset</summary>
    <form onSubmit={submit}>
      <label>Recipient Miden address<input name="recipient" placeholder="mtst1… or 0x…" autoComplete="off" spellCheck={false} required
        onChange={() => setError('')} /></label>
      {error && <p role="alert">{error}</p>}
      <button>Review non-fungible send</button>
    </form>
  </details>;
}

export default function NonFungibleInventory({ accountId, snapshot, disabled, prepare }: {
  accountId: string; snapshot?: AccountSnapshot; disabled: boolean; prepare: PrepareSend;
}) {
  let content;
  if (!snapshot || snapshot.account.id !== accountId) {
    content = <p>Check status to read this account’s vault.</p>;
  } else if (snapshot.pending || snapshot.account.nonce !== BigInt(snapshot.guardian.nonce) ||
      snapshot.account.commitment !== '0x' + snapshot.guardian.commitment.replace(/^0x/i, '').toLowerCase().padStart(64, '0')) {
    content = <p>The account is updating. Check status again to see its assets.</p>;
  } else {
    const assets = snapshot.account.assets.filter(asset => asset.kind === 'nonFungible');
    content = <>
      <p>Account nonce {snapshot.account.nonce.toString()}. Last chain sync reached block {snapshot.syncHeight}.</p>
      {assets.length ? <ul aria-label="Assets in this vault">{assets.map(asset => {
        const name = testnetMidenName(asset);
        return <li key={`${asset.issuerId}:${asset.vaultKey}:${asset.value}`}>
          {name && <strong>{name}</strong>}
          <dl><dt>Issuer</dt><dd><code>{asset.issuerId}</code></dd>
            <dt>Vault key</dt><dd><code>{asset.vaultKey}</code></dd>
            <dt>Value</dt><dd><code>{asset.value}</code></dd></dl>
          {!disabled && <SendAsset key={`${snapshot.account.commitment}:${snapshot.account.nonce}`} asset={asset} prepare={prepare} />}
        </li>;
      })}</ul> : <p>No non-fungible assets in this account snapshot.</p>}
    </>;
  }
  return <details aria-label="Non-fungible assets"><summary>Non-fungible assets</summary>{content}</details>;
}
