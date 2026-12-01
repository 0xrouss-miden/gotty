import type { Eip1193Provider } from '@gotty/miden';

type WalletEvents = Required<Pick<Eip1193Provider, 'on' | 'removeListener'>>;

/** Track the host wallet while the panel displays live or last-known Miden data. */
export function watchWalletSelection(provider: WalletEvents, address: string, lifetime: AbortController) {
  const changed = () => lifetime.abort(new DOMException('The selected Ethereum wallet changed.', 'AbortError'));
  let firstAccount: string | undefined;
  function checkAccounts(accounts: string[]) {
    const first = accounts[0]?.toLowerCase();
    if (!accounts.some(account => account.toLowerCase() === address.toLowerCase()) ||
        (firstAccount !== undefined && first !== firstAccount)) changed();
    firstAccount = first;
  }
  lifetime.signal.throwIfAborted();
  lifetime.signal.addEventListener('abort', () => {
    provider.removeListener('accountsChanged', checkAccounts);
    provider.removeListener('disconnect', changed);
  }, { once: true });
  provider.on('accountsChanged', checkAccounts);
  if (!lifetime.signal.aborted) provider.on('disconnect', changed);
  lifetime.signal.throwIfAborted();
  return checkAccounts;
}
