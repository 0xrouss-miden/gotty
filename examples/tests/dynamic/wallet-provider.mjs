import { InternalRpcError, UserRejectedRequestError } from 'viem';
import { approvalHash, token, reserve } from '../../../bridge/tests/arc-fixture.ts';
import { countPrompt, eth, funding, hold, params, scenario, sender } from './scenario.mjs';

export const isEvmWalletProvider = () => true;

export function createWalletClientForWalletAccount() {
  if (!funding || params.has('external')) throw new Error('Unexpected embedded transaction');
  return { account: { type: 'local', address: sender, async signTransaction(tx) {
    if (tx.to !== token || tx.chainId !== 5042002 || tx.value !== 0n || tx.gas !== 50000n ||
        !tx.data.startsWith('0x095ea7b3') || !window.setup.verifiedArc) throw new Error('Unexpected approval');
    countPrompt('sign');
    (scenario.localNonces ??= []).push(tx.nonce);
    if (scenario.delayLocalSignature) await hold('returnLocalSignature');
    return '0x1234';
  } } };
}

const provider = {
  get walletProviderType() {
    return scenario.walletConnect ? 'walletConnect' : scenario.mobileMetaMask ? 'qrCode' : 'browserExtension';
  },
  metadata: { displayName: 'MetaMask' },
  getSession() {
    if (!scenario.walletConnect) throw new Error('No WalletConnect session');
    const grant = scenario.grant?.();
    const chains = ['eip155:1'];
    if (grant !== 'excluded chain') chains.push('eip155:5042002');
    const account = grant === 'wrong account' ? '0x' + '99'.repeat(20) : sender;
    const accounts = ['eip155:1:' + sender];
    if (grant !== 'wrong network') accounts.push('eip155:5042002:' + account);
    const methods = grant === 'missing method' ? ['eth_signTypedData_v4'] : ['eth_sendTransaction'];
    return { namespaces: { eip155: { accounts, chains, methods } } };
  },
  async getActiveNetworkId() {
    return { networkId: String(Number(sessionStorage.network)) };
  },
  async switchActiveNetwork({ networkId }) {
    if (!scenario.walletConnect && !scenario.mobileMetaMask) throw new Error('Use the injected wallet switch');
    if (scenario.unpaired) throw new Error('Network not granted');
    scenario.networkSelection = networkId;
    if (!scenario.ignoreSelection) sessionStorage.network = '0x' + Number(networkId).toString(16);
  },
  async request({ method, params }) {
    if (method === 'wallet_requestPermissions') countPrompt('access');
    if (scenario.walletConnect && method !== 'eth_sendTransaction') throw new Error('Unnegotiated WalletConnect method');
    if (scenario.pauseWallet?.(method)) await hold('resumeWallet');
    if (method === 'eth_accounts') {
      if (scenario.accountAccess === 'denied') throw Object.assign(new Error('Account access required'), { code: 4100 });
      if (scenario.accountAccess === 'hidden') return [];
      return [scenario.activeAddress ?? sender];
    }
    if (method === 'eth_chainId') {
      scenario.onChainRead?.();
      return sessionStorage.network ?? '0x4cef52';
    }
    if (method === 'wallet_requestPermissions') {
      if (JSON.stringify(params) !== '[{"eth_accounts":{}}]') throw new Error('Unexpected permissions');
      if (scenario.switchDuringAccess) scenario.activeAddress = '0x' + '99'.repeat(20);
      scenario.unauthorized = false;
      delete scenario.accountAccess;
      return [];
    }
    if (method === 'wallet_switchEthereumChain') {
      if (scenario.mobileMetaMask) return null; // Only Dynamic can change the active scope.
      if (scenario.missingArc && params[0].chainId === '0x4cef52') {
        const cause = Object.assign(new Error('Network unavailable'), { code: -32603, data: { originalError: { code: 4902 } } });
        throw new InternalRpcError(cause);
      }
      if ((!eth && !window.testBridgeSend) || params[0].chainId !== '0xaa36a7') throw new Error('Unexpected network');
      sessionStorage.network = params[0].chainId;
      return null;
    }
    if (method === 'wallet_addEthereumChain' && scenario.missingArc) {
      countPrompt('add Arc');
      scenario.addedChain = params[0];
      if (!scenario.ignoreSelection) sessionStorage.network = params[0].chainId;
      if (scenario.switchDuringAccess) scenario.activeAddress = '0x' + '99'.repeat(20);
      return null;
    }
    if (window.testBridgeSend && method === 'eth_sendTransaction') return window.testBridgeSend(params[0]);
    if (eth && method === 'eth_sendTransaction') {
      const [tx] = params;
      if (tx.to.toLowerCase() !== '0x528e26b25a34a4a5d0dbda1d57d318153d2ed582' || tx.from.toLowerCase() !== sender ||
          tx.chainId !== sessionStorage.network || BigInt(tx.value) !== 10n ** 18n) throw new Error('Unexpected ETH transfer');
      countPrompt('deposit ETH');
      sessionStorage.ethTransfer = JSON.stringify(tx);
      throw new Error('Lost Sepolia wallet reply');
    }
    const [tx] = params;
    if (method !== 'eth_sendTransaction' || tx.from.toLowerCase() !== sender || tx.chainId !== '0x4cef52') throw new Error('Wrong transaction');
    if ((scenario.walletConnect || scenario.mobileMetaMask) && sessionStorage.network !== tx.chainId) throw new Error('Wrong session network');
    if (tx.to === token) {
      countPrompt('approve');
      if (scenario.wrappedApprovalError) {
        const cause = Object.assign(new Error('Approval unavailable'), { code: scenario.wrappedApprovalError });
        throw new InternalRpcError(new UserRejectedRequestError(cause));
      }
      if (scenario.approvalError) throw Object.assign(new Error('Approval unavailable'), {
        code: scenario.approvalError, rpcCode: scenario.rpcCode,
      });
      if (scenario.unauthorized) throw Object.assign(new Error('private fixture rejection'), { code: 4100 });
      if (scenario.lostApproval === 'abort') throw new DOMException('Reply lost: private fixture', 'AbortError');
      if (scenario.lostApproval) throw Object.assign(new Error('Lost approval reply'), { code: -32603 });
      if (scenario.delayApproval) await hold('returnApproval');
      return approvalHash;
    }
    if (tx.to !== reserve) throw new Error('Wrong xReserve contract');
    countPrompt('deposit');
    sessionStorage.depositData = tx.data;
    throw new Error('Lost wallet reply');
  },
};

// Dynamic keeps the registered provider object until another provider
// takes its place. The selected account can stay exactly the same.
let registered = provider;
scenario.replaceProvider = () => { registered = { ...provider }; };
export const getWalletProviderFromWalletAccount = () => registered;
