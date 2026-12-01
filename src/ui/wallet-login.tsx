import { useEffect, useRef, useState } from 'react';
import {
  connectWalletOption, isMobile, verifyWalletAccount, WalletScreeningBlockedError,
  type DynamicClient, type WalletAccount, type WalletOption,
} from '@dynamic-labs-sdk/client';
import { useGetWalletOptionsCatalogue } from '@dynamic-labs-sdk/react-hooks';
import { WalletCards } from 'lucide-react';
import { QRCodeCanvas } from 'qrcode.react';
import { describeError, ErrorMessage, Modal } from './shared.tsx';

type Selection = { name: string; uri?: string; account?: WalletAccount };

export function WalletLogin({ client, onStart, onError, onClose }: {
  client: DynamicClient; onStart: () => void; onError: () => void; onClose: () => void;
}) {
  const { data: catalogue, isFetching, isError, refetch } = useGetWalletOptionsCatalogue({ includeMobileOptions: true });
  const [search, setSearch] = useState('');
  const [selection, setSelection] = useState<Selection>();
  const [verifying, setVerifying] = useState(false);
  const [error, setError] = useState('');
  const connection = useRef<AbortController | null>(null);

  useEffect(() => () => connection.current?.abort(), []);

  const wallets = catalogue?.filter(wallet => wallet.connectionOptions.some(option => option.chain === 'EVM')) ?? [];
  const visibleWallets = wallets.filter(wallet => wallet.name.toLowerCase().includes(search.trim().toLowerCase()));

  function report(failure: unknown, fallback: string) {
    onError();
    if (failure instanceof WalletScreeningBlockedError) setError('Dynamic blocked sign-in with this wallet.');
    else setError(describeError(failure, fallback));
  }

  async function connect(wallet: WalletOption) {
    if (connection.current) return;
    const controller = new AbortController();
    connection.current = controller;
    setSelection({ name: wallet.name });
    setError('');
    onStart();
    try {
      const account = await connectWalletOption({
        walletKey: wallet.key,
        chain: 'EVM',
        walletOptionsCatalogue: catalogue,
        onConnectionUri: ({ uri }) => {
          if (!controller.signal.aborted) setSelection({ name: wallet.name, uri });
        },
      }, client);
      if (!controller.signal.aborted) setSelection({ name: wallet.name, account });
    } catch (failure) {
      if (controller.signal.aborted) return;
      setSelection(undefined);
      report(failure, `Unable to connect to ${wallet.name}. Try again.`);
    } finally { connection.current = null; }
  }

  async function verify() {
    const account = selection?.account;
    if (!account || verifying) return;
    setVerifying(true);
    setError('');
    try {
      await verifyWalletAccount({ walletAccount: account }, client);
    } catch (failure) {
      report(failure, 'Unable to sign in. Approve the sign-in message in your wallet.');
    } finally { setVerifying(false); }
  }

  function close() {
    connection.current?.abort();
    onClose();
  }

  return <Modal title="Sign in with a wallet" onClose={verifying ? undefined : close}>
    <div className="form-stack">
      {error && <ErrorMessage>{error}</ErrorMessage>}
      {selection ? <>
        {selection.account ? <>
          <div className="address-group wallet-login-address"><span>{selection.name}</span><code>{selection.account.address}</code></div>
          <button className="button primary" onClick={() => void verify()} disabled={verifying}>
            {verifying ? 'Waiting for wallet signature…' : 'Sign in'}
          </button>
          <button className="text-button" disabled={verifying} onClick={() => { setSelection(undefined); setError(''); }}>Choose another wallet</button>
        </> : <>
          <p className="muted" role="status">{selection.uri ? `Scan the code with ${selection.name}.` : `Approve the connection in ${selection.name}.`}</p>
          {selection.uri && <>
            <QRCodeCanvas value={selection.uri} size={216} marginSize={4} title={`${selection.name} pairing code`} className="wallet-pairing-code" />
            {isMobile() && <a className="button primary" href={selection.uri}>Open {selection.name}</a>}
          </>}
        </>}
      </> : <>
        <label>Search wallets
          <input type="search" autoFocus value={search} onChange={event => setSearch(event.target.value)} />
        </label>
        {visibleWallets.length > 0 ? <ul className="list-plain wallet-options">
          {visibleWallets.map(wallet => <li key={wallet.key}>
            <button className="button secondary" onClick={() => void connect(wallet)}>
              {wallet.iconUrl ? <img src={wallet.iconUrl} width={24} height={24} alt="" loading="lazy" /> : <WalletCards size={24} />}
              {wallet.name}
            </button>
          </li>)}
        </ul> : isFetching ? <p className="muted" role="status">Loading wallets…</p> : isError ? <>
          <ErrorMessage>Unable to load wallets.</ErrorMessage>
          <button className="button secondary" onClick={() => void refetch()}>Try again</button>
        </> : <p className="muted">{search.trim() ? 'No matching wallets.' : 'Open the app in a browser with an EVM wallet installed.'}</p>}
      </>}
    </div>
  </Modal>;
}
