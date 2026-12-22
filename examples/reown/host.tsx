import { createAppKit, useAppKit, useAppKitAccount, useAppKitProvider, type AppKit, type Provider } from '@reown/appkit/react';
import { EthersAdapter } from '@reown/appkit-adapter-ethers';
import { sepolia } from '@reown/appkit/networks';
import { isAddress } from 'viem';
import { WalletPanel } from '../shared/WalletPanel';
import { watchWalletSelection } from '../shared/walletSelection';

export function openHost(projectId: string) {
  const appKit = createAppKit({
    adapters: [new EthersAdapter()], networks: [sepolia], projectId,
    metadata: { name: 'Gotty Reown example', description: 'Miden Testnet wallet', url: location.origin, icons: [] },
    features: { analytics: false, email: false, socials: false },
  });
  return <ReownHost appKit={appKit} />;
}

function ReownHost({ appKit }: { appKit: AppKit }) {
  const { open } = useAppKit();
  const { isConnected, address } = useAppKitAccount({ namespace: 'eip155' });
  const { walletProvider } = useAppKitProvider<Provider>('eip155');
  if (!isConnected || !address || !isAddress(address) || !walletProvider) {
    return <button onClick={() => void open({ view: 'Connect', namespace: 'eip155' })}>Connect Ethereum wallet</button>;
  }
  return <WalletPanel address={address} profile={address} source={walletProvider}
    getWallet={async lifetime => {
      const checkAccounts = watchWalletSelection(walletProvider, address, lifetime);
      checkAccounts(await walletProvider.request<string[]>({ method: 'eth_accounts' }));
      lifetime.signal.throwIfAborted();
      const { fromEip1193 } = await import('@gotty/miden');
      return fromEip1193({ address, provider: walletProvider });
    }}
    disconnect={() => appKit.disconnect('eip155')} disconnectLabel="Disconnect Ethereum wallet" />;
}
