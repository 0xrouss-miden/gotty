import { useRef, useState } from 'react';
import type { Asset } from '@miden-sdk/miden-wallet-adapter-base';
import { useWallet } from '@miden-sdk/miden-wallet-adapter-react';

export function FungibleBalances({ account }: { account: string }) {
  const { requestAssets } = useWallet();
  const [assets, setAssets] = useState<Asset[]>();
  const [error, setError] = useState('');
  const [reading, setReading] = useState(false);
  const inFlight = useRef(false);

  async function read() {
    if (!requestAssets || inFlight.current) return;
    inFlight.current = true;
    setReading(true);
    setAssets(undefined);
    setError('');
    try { setAssets(await requestAssets()); }
    catch (cause) {
      setError(cause instanceof Error && cause.name === 'WalletPrivateDataPermissionError'
        ? 'The wallet declined to share balances.' : 'Balances are unavailable. You can request them again.');
    } finally { inFlight.current = false; setReading(false); }
  }

  return <section aria-label="Fungible balances">
    <h2>Fungible balances</h2>
    <p>Miden account <code>{account}</code></p>
    <button disabled={!requestAssets || reading} onClick={() => void read()}>Request balances</button>
    {reading && <p role="status">Waiting for the wallet…</p>}
    {assets && (assets.length ? <table>
      <caption>Balances shared by the wallet</caption>
      <thead><tr><th scope="col">Faucet ID</th><th scope="col">Amount in base units</th></tr></thead>
      <tbody>{assets.map(asset => <tr key={asset.faucetId}><td><code>{asset.faucetId}</code></td><td>{asset.amount}</td></tr>)}</tbody>
    </table> : <p role="status">This account holds no fungible assets.</p>)}
    {error && <p role="alert">{error}</p>}
  </section>;
}
