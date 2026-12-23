let selected;
export const PrivyProvider = ({ children }) => children;
export const usePrivy = () => ({ ready: true, authenticated: true, user: { id: 'local-user' } });
export const useWallets = () => ({ ready: true, wallets: [selected] });

export function selectPrivyWallet(address, state) {
  state.prompts = 0;
  const provider = {
    on() {}, removeListener() {},
    async request({ method }) {
      if (method === 'eth_accounts') {
        if (state.readFailure) throw Object.assign(new Error('Account lookup failed'), { code: state.readFailure });
        if (state.holdAccounts) {
          state.holdAccounts = false;
          await new Promise(resolve => { state.releaseAccounts = resolve; });
        }
        return state.deselected ? [] : [address];
      }
      if (method === 'eth_signTypedData_v4') {
        state.prompts++;
        if (state.afterPrompt) {
          state.readFailure = state.afterPrompt;
          return '0x' + '11'.repeat(65);
        }
        throw new Error('Local wallet declined the prompt.');
      }
      throw new Error(`Unexpected wallet request: ${method}`);
    },
  };
  selected = { address, connectedAt: 1, walletClientType: 'injected', connectorType: 'injected',
    getEthereumProvider: async () => provider };
}
