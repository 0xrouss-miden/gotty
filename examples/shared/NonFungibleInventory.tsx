import type { AccountSnapshot } from '@gotty/miden';
import { testnetMidenName } from './midenName';

export default function NonFungibleInventory({ accountId, snapshot }: { accountId: string; snapshot?: AccountSnapshot }) {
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
        return <li key={asset.vaultKey}>
          {name && <strong>{name}</strong>}
          <dl><dt>Issuer</dt><dd><code>{asset.issuerId}</code></dd>
            <dt>Vault key</dt><dd><code>{asset.vaultKey}</code></dd>
            <dt>Value</dt><dd><code>{asset.value}</code></dd></dl>
        </li>;
      })}</ul> : <p>No non-fungible assets in this account snapshot.</p>}
    </>;
  }
  return <details aria-label="Non-fungible assets"><summary>Non-fungible assets</summary>{content}</details>;
}
