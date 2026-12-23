import { useState } from 'react';
import { PrivyProvider, usePrivy, useWallets, type ConnectedWallet } from '@privy-io/react-auth';
import { createWalletClient, custom, isAddress, ProviderDisconnectedError, UnauthorizedProviderError } from 'viem';
import { WalletPanel } from '../shared/WalletPanel';
import { watchWalletSelection } from '../shared/walletSelection';

export function openHost(appId: string) {
  return <PrivyProvider appId={appId} config={{
    loginMethods: ['email', 'wallet'],
    embeddedWallets: { ethereum: { createOnLogin: 'users-without-wallets' } },
  }}><PrivyHost /></PrivyProvider>;
}

function walletId(wallet: ConnectedWallet) {
  return `${wallet.walletClientType}:${wallet.connectorType}:${wallet.address.toLowerCase()}`;
}

async function getSelectedSigner(wallet: ConnectedWallet, lifetime: AbortController) {
  const { signal } = lifetime;
  const address = wallet.address;
  if (!isAddress(address)) throw new Error('Choose an Ethereum address.');
  const [provider, { fromTypedDataSigner }] = await Promise.all([wallet.getEthereumProvider(), import('@gotty/miden')]);
  signal.throwIfAborted();
  const client = createWalletClient({ account: address, transport: custom(provider, { retryCount: 0 }) });
  const checkAccounts = watchWalletSelection(provider, address, lifetime);

  async function checkSelected(signingSignal: AbortSignal) {
    // Each approval needs its own observation, including a retry while an older read drains.
    const accounts = await client.request({ method: 'eth_accounts' }, { dedupe: false }).catch(error => {
      signingSignal.throwIfAborted();
      if (error instanceof UnauthorizedProviderError || error instanceof ProviderDisconnectedError) {
        lifetime.abort();
        signal.throwIfAborted();
      }
      // Even a 4001 here concerns the account read. The wallet might already have signed.
      throw new Error('Could not read the connected Ethereum accounts.');
    });
    signingSignal.throwIfAborted();
    checkAccounts(accounts);
    signingSignal.throwIfAborted();
  }

  // A remembered login may open without calling the signer.
  await checkSelected(signal);
  return fromTypedDataSigner({ address, signTypedData: async (data, signingSignal, beforePrompt) => {
    await checkSelected(signingSignal);
    await beforePrompt?.();
    signingSignal.throwIfAborted();
    const signature = await client.signTypedData({ ...data, account: address });
    signingSignal.throwIfAborted();
    await checkSelected(signingSignal);
    return signature;
  } });
}

function PrivyHost() {
  const { ready, authenticated, user, login, logout, connectWallet } = usePrivy();
  const { ready: walletsReady, wallets } = useWallets();
  const [selection, setSelection] = useState('');
  if (!ready) return <p role="status">Loading Privy…</p>;
  if (!authenticated || !user) return <button onClick={() => login()}>Sign in with Privy</button>;
  if (!walletsReady) return <p role="status">Loading wallets…</p>;
  const selected = wallets.find(wallet => walletId(wallet) === selection) ?? (wallets.length === 1 ? wallets[0] : undefined);
  return <>
    <label>Ethereum wallet<select value={selected ? walletId(selected) : ''} onChange={event => setSelection(event.target.value)}>
      <option value="" disabled>Choose a wallet</option>
      {wallets.map(wallet => <option key={walletId(wallet)} value={walletId(wallet)}>{wallet.walletClientType} · {wallet.address}</option>)}
    </select></label>
    <button className="secondary" onClick={() => connectWallet()}>Connect another wallet</button>
    {selected ? <WalletPanel key={user.id} profile={user.id} source={`${walletId(selected)}:${selected.connectedAt}`} address={selected.address}
      getWallet={lifetime => getSelectedSigner(selected, lifetime)} disconnect={logout} disconnectLabel="Sign out of Privy" />
      : <button className="secondary" onClick={() => void logout()}>Sign out of Privy</button>}
  </>;
}
