// Simulate the adapter callbacks at the demo boundary. No wallet or MFA service
// participates in this test. A live sandbox is still required for policy checks.
import {
  ApprovalPublicationError, GuardianSessionEndedError, LocalProverUnavailableError, PilotError,
  ReviewCanceledError, ReviewExpiredError, ReviewPreflightError, SpendingSignatureRejectedError, WalletRequestError,
} from '@gotty/miden/miden/errors';
import { BaseError, InternalRpcError, UserRejectedRequestError } from 'viem';
import { MfaInvalidOtpError, MfaRateLimitedError } from './authenticator.mjs';
import { sender as arcSender, recipient, issuer, noteId, approvalHash, token, reserve } from '../../../bridge/tests/arc-fixture.ts';
export * from './authenticator.mjs';
export { ApprovalPublicationError, GuardianSessionEndedError, PilotError } from '@gotty/miden/miden/errors';
export { formatAmount, parseAmount } from '@gotty/miden/miden/amount';

const params = new URLSearchParams(location.search);
const funding = params.has('bridge');
const id = funding ? recipient : '0x' + '22'.repeat(15);
const tokenId = funding ? issuer : '0x' + '33'.repeat(15);
const word = number => '0x' + number.toString(16).padStart(64, '0');
const eth = params.has('eth');
const sender = params.has('sepolia') ? '0x' + '11'.repeat(20) : arcSender;
const ethIssuer = '0x7c6d1dc7fb7045913d524bbef017f5';
const note = params.has('payment') ? { id: word(21), visibility: 'public', amount: 1_000_000n, faucetId: tokenId, sender: id }
  : eth ? { id: noteId, visibility: 'public', amount: 100_000_000n, faucetId: ethIssuer, sender: ethIssuer }
  : funding ? { id: noteId, visibility: 'public', amount: 1_000_000n, faucetId: tokenId, sender: issuer }
  : { id: word(21), visibility: 'public', amount: 10000n, faucetId: tokenId, sender: id };
const selection = [{ id: 'wallet', address: funding ? sender : '0x' + '11'.repeat(20) }];
export const user = { id: 'fixture', email: 'w'.repeat(48) + '@example.invalid', verifiedCredentials: [] };
if (params.has('login')) user.needsMfa = true;
if (params.has('external')) {
  selection[0].verifiedCredentialId = 'external';
  user.lastVerifiedCredentialId = 'external';
  user.verifiedCredentials = [{ id: 'external', format: 'blockchain', address: selection[0].address }];
}
const client = { user, projectSettings: {
  environmentName: params.has('live') ? 'live' : 'sandbox',
  security: { mfa: { enabled: true, methods: [{ type: 'totp', enabled: !params.has('disabled') }] } },
} };
export const useDynamicClient = () => client;
export function updateUser(changes) {
  client.user = { ...client.user, ...changes };
  return client.user;
}
export const useGetWalletAccounts = () => ({ data: selection });
export function verifiedEvmWallets() {
  if (scenario.failure === 'missing') return [];
  if (scenario.otherWallet) return [{ id: 'alternate', address: scenario.otherWallet }];
  if (scenario.failure === 'multiple') return [...selection, { id: 'second', address: '0x' + '22'.repeat(20) }];
  return selection;
}
export const isWaasWalletAccount = () => !params.has('external');
function countPrompt(action) {
  sessionStorage.prompts = JSON.stringify([...JSON.parse(sessionStorage.prompts ?? '[]'), action]);
}
async function waitForClaimCancel(stage, proposalId, signal) {
  if (scenario.pauseClaim !== stage) return;
  signal.throwIfAborted();
  await new Promise((_, reject) => {
    scenario.cancelClaim = () => reject(stage === 'signer' ? new DOMException('Canceled', 'AbortError') : new ReviewCanceledError(proposalId));
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  }).finally(() => { delete scenario.cancelClaim; });
}
export const isEvmWalletProvider = () => true;
export function createWalletClientForWalletAccount() {
  if (!funding || params.has('external')) throw new Error('Unexpected embedded transaction');
  return { account: { type: 'local', address: sender, async signTransaction(tx) {
    if (tx.to !== token || tx.chainId !== 5042002 || tx.value !== 0n || tx.gas !== 50000n ||
        !tx.data.startsWith('0x095ea7b3') || !window.setup.verifiedArc) throw new Error('Unexpected approval');
    countPrompt('sign');
    if (scenario.delayLocalSignature) await hold('returnLocalSignature');
    return '0x1234';
  } } };
}
export const getWalletProviderFromWalletAccount = () => ({
  walletProviderType: scenario.walletConnect ? 'walletConnect' : scenario.mobileMetaMask ? 'qrCode' : 'browserExtension',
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
      if ((!eth && !window.testBridgeSend) || params[0].chainId !== '0xaa36a7') throw new Error('Unexpected network');
      sessionStorage.network = params[0].chainId;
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
      if (scenario.lostApproval) throw Object.assign(new Error('Lost approval reply'), { code: -32603 });
      if (scenario.delayApproval) await hold('returnApproval');
      return approvalHash;
    }
    if (tx.to !== reserve) throw new Error('Wrong xReserve contract');
    countPrompt('deposit');
    sessionStorage.depositData = tx.data;
    throw new Error('Lost wallet reply');
  },
});
export const refreshAuth = async () => {
  scenario.authRefreshes++;
  if (scenario.failure === 'device') {
    await hold('releaseDeviceCheck');
    throw new Error('expired device verification: private fixture');
  }
  throw new Error('private fixture session refresh failed');
};
// Wallet lookup and authenticator setup use this same authenticated profile read.
export const refreshUser = async current => {
  scenario.profileReads++;
  if (scenario.failure === 'network') throw new TypeError('Failed to fetch private fixture');
  if (scenario.failure === 'wallet') throw new UserNotAuthenticatedError('expired session: private fixture');
  if (scenario.failure === 'profile') throw new Error('private fixture profile');
  if (scenario.failure === 'missingProfile') return undefined;
  if (scenario.failure === 'switched') current.user = { ...user, id: 'other' };
  if (scenario.failure === 'deviceAfterRead') current.user = { ...user, deviceRequired: true };
  if (scenario.failure === 'mfaAfterRead') current.user = { ...user, needsMfa: true };
  if (scenario.failure === 'fieldsAfterRead') current.user = { ...user, missingFields: [{ name: 'email' }] };
  if (scenario.completedElsewhere) {
    window.setup.pending = false;
    updateUser({ missingFields: [] });
  }
  scenario.staleWalletList = false;
  return current.user;
};
export const getChainsMissingWaasWalletAccounts = () => {
  scenario.lookups++;
  if (scenario.failure === 'lookup') throw new Error('private fixture');
  return scenario.staleWalletList || scenario.failure === 'creation' ? ['EVM'] : [];
};
export const createWaasWalletAccounts = async () => {
  scenario.creations++;
  throw new WaasOnboardingIncompleteError('private fixture');
};
export function requireDynamicUser(current, userId) {
  if (current.user.id !== userId) throw new DOMException('Session ended', 'AbortError');
  if (current.user.deviceRequired) throw new Error('private fixture device verification');
  return current.user;
}
export const fromDynamicWallet = callbacks => callbacks;
export const midenTestnet = { tokenId, proverUrl: 'https://prover.example', noteTransportUrl: 'https://transport.example' };

export function WalletLogin() { throw new Error('Unexpected sign-in attempt'); }
export class UserRejectedError extends Error {}
export class UserNotAuthenticatedError extends Error {}
export class UnauthorizedError extends Error {}
export class WaasLoadFailedError extends Error {}
export class WaasOnboardingIncompleteError extends Error {}

const scenario = window.signing = {
  authRefreshes: 0, profileReads: 0, lookups: 0, creations: 0,
  connections: 0, signatures: 0, resumes: 0, submissions: 0, challenges: 0, connectionChecks: 0, attempts: 0, deliveries: [], claimChecks: [],
};
const hold = name => new Promise(resolve => { scenario[name] = resolve; });

// Count every call before checking its input, including a rejected call during the countdown.
function checkInput(code) {
  if (typeof code !== 'string' || code !== scenario.expectedCode) throw new Error('Unexpected verification input');
  delete scenario.expectedCode;
}

export async function connectMiden({ wallet, proving, signal, onProgress, onOperationUpdate }) {
  scenario.connections++;
  if (scenario.failure) {
    if (scenario.failure === 'missingModule') {
      const { connectGuardianSigner } = await import('@gotty/miden/signer');
      throw new Error('Unexpectedly loaded ' + connectGuardianSigner.name);
    }
    if (scenario.failure === 'signerNetwork') throw new TypeError('Failed to fetch private fixture');
    if (scenario.failure === 'identity') throw new WaasLoadFailedError('private fixture');
    if (scenario.failure === 'onboarding') throw new WaasOnboardingIncompleteError('private fixture');
    if (scenario.failure === 'client') {
      wallet.onSignature();
      scenario.signatures++;
      throw new DOMException('private fixture', 'QuotaExceededError');
    }
    if (scenario.failure === 'rate') throw new MfaRateLimitedError('private fixture');
    if (scenario.failure === 'rejected') throw new WalletRequestError('wallet_request_rejected', 4001, new UserRejectedError('private fixture'));
    if (scenario.failure === 'known') throw new PilotError('Select a verified wallet.');
    onProgress('guardian');
    if (scenario.failure === 'guardian') throw new TypeError('Failed to fetch private fixture');
    onProgress('recovery');
    throw new Error('private fixture');
  }
  if (scenario.verifyConnection) {
    for (const [index, stage] of [undefined, 'guardian', 'recovery'].entries()) {
      if (stage) onProgress(stage);
      const method = scenario.methods?.[index] ?? 'email';
      let sent = false;
      await wallet.onStepUp({ method, async send() { sent = true; }, async verify(code) {
        scenario.connectionChecks++;
        if (method === 'email' && !sent) throw new Error('Expected email verification');
        checkInput(code);
        if (scenario.holdVerification) await hold('releaseVerification');
        if (scenario.verificationFailure === 'expired') throw new Error('Verification code expired: private fixture');
        if (scenario.verificationFailure === 'invalid') throw new MfaInvalidOtpError('private fixture');
        if (scenario.verificationFailure === 'limited') throw new MfaRateLimitedError('private fixture');
      } }, signal);
      signal.throwIfAborted();
      wallet.onSignature();
      scenario.signatures++;
    }
  } else onProgress('guardian');
  const guardian = new AbortController();
  scenario.endSession = () => guardian.abort(new GuardianSessionEndedError('expired'));
  scenario.suspend = () => guardian.abort(new PilotError('The browser suspended this page.'));
  let pending = false;
  let operation;
  let retained;
  const propose = nonce => operation = { version: 1, network: 'testnet', accountId: id, guardianCommitment: word(101),
    proposalId: word(++scenario.attempts), nonce, scanFrom: 98, approvalExpiresAt: 130 };
  // The SDK saves the transaction ID just before it submits.
  async function submit(lifetime, progress) {
    await onOperationUpdate({ ...operation, txId: word(99), txExpiresAt: 127 }, lifetime);
    progress('submitting');
    scenario.submissions++;
  }
  return {
    id, address: id, tokenId, signal: AbortSignal.any([signal, guardian.signal]), proving, recovered: true,
    watchAccount: () => () => {}, async close() {},
    cancelReview(id) {
      retained = undefined;
      if (id === operation?.proposalId) scenario.cancelClaim?.();
    },
    async refresh() {
      if (scenario.expiredSync) throw new Error('session expired: private fixture');
      return { balance: scenario.balance ?? (eth ? 1_000_000n : 0n), notes: [note], pending, syncHeight: pending ? 131 : 105,
        history: scenario.historyUnavailable ? [] : (scenario.history ?? []).slice(0, 12),
        historyUnavailable: scenario.historyUnavailable, receipt: scenario.receipt,
        retryProof: scenario.outcome === 'unproved',
        guardian: { nonce: 1 }, account: { id, assets: [], nonce: 1n, commitment: word(101) } };
    },
    async getOperationStatus(handle) {
      if (funding && handle.txId === word(99) && handle.proposalId === scenario.previousClaim?.proposalId) {
        return { status: scenario.previousClaim.status };
      }
      if (funding && handle.txId === word(99)) return { status: 'confirmed', receipt: { proposalId: handle.proposalId,
        ...(scenario.included && { txId: handle.txId, block: 109 }) } };
      return { status: handle.txId ? 'pending' : 'unknown' };
    },
    async getHistory({ cursor }) {
      if (funding && scenario.included) {
        const input = { noteId: scenario.otherClaim ? word(33) : note.id, tag: 'p2id', noteType: 'public',
          assets: [{ kind: 'fungible', assetId: note.faucetId, amount: String(note.amount) }] };
        return { entries: [{ nonce: 2, status: 'canonical', inputNotes: [input], outputNotes: [] }] };
      }
      const from = Number(cursor ?? 0), to = from + 13;
      return { entries: scenario.history.slice(from, to), nextCursor: to < scenario.history.length ? String(to) : undefined };
    },
    async getPrivateNoteFile({ nonce, noteId }) {
      const file = scenario.noteFile;
      return file?.nonce === nonce && file.noteId === noteId ? file : null;
    },
    async deliverPrivateNote({ nonce, noteId }) {
      scenario.deliveries.push([nonce, noteId]);
      if (scenario.relayFailure) throw new Error('private fixture relay');
      return !scenario.awaitingNode;
    },
    async isPrivateNoteClaimed({ nonce, noteId, signal }) {
      scenario.claimChecks.push([nonce, noteId]);
      scenario.claimSignal = signal;
      if (scenario.claimPending) await new Promise(() => {});
      signal.throwIfAborted();
      if (scenario.claimFailure || scenario.failingNote === noteId) throw new Error('private fixture node');
      return Boolean(scenario.claimed?.includes(noteId));
    },
    async prepareSend({ to, amount, faucetId, visibility, confirmDisclosure, ...rest }) {
      if (visibility !== 'private' || Object.keys(rest).length) throw new Error('Unexpected payment');
      const url = 'https://service.example';
      if (!await confirmDisclosure({ action: 'send', recipientId: to, faucetId, amount, prover: { mode: proving, url },
        guardian: { url, receives: 'payment-details-and-salt' }, rpc: { url, noteLookup: 'output-note-id' } }, signal)) throw new Error('Declined');
      propose(3);
      return { kind: 'send', id: operation.proposalId, operation, noteId: word(22), recipient: to, amount, visibility,
        faucetId, feeFaucetId: tokenId, fee: 126n, expiresAt: 130 };
    },
    async prepareClaim(noteId, options) {
      if (scenario.consumed) throw new PilotError('This note has already been claimed.');
      if (eth && options?.faucetId !== ethIssuer) throw new Error('Unexpected note issuer');
      if (scenario.expiredReview) throw new Error('Authorization expired: private fixture');
      if (noteId !== note.id || pending) throw new Error('Unexpected claim');
      propose(2);
      return { kind: 'claim', id: operation.proposalId, operation, noteId, amount: note.amount,
        visibility: 'public', faucetId: note.faucetId, feeFaucetId: tokenId, fee: 126n, expiresAt: 130 };
    },
    async authorize(proposalId, lifetime, progress, verifyCheckpoint) {
      if (proposalId !== operation.proposalId) throw new Error('Wrong approval');
      await onOperationUpdate(operation, lifetime);
      if (funding) {
        if (scenario.expireClaim === 'sync') throw new ReviewExpiredError('review_expired', proposalId);
        progress('signing');
        await verifyCheckpoint?.(operation, lifetime);
        await waitForClaimCancel('height', proposalId, lifetime);
        if (scenario.heightUnavailable) throw new ReviewPreflightError('review_height_unavailable', proposalId, new Error('RPC unavailable'));
        if (scenario.walletCheck === 'before') {
          throw new ReviewPreflightError('review_wallet_unavailable', proposalId, new Error('Account lookup unavailable'));
        }
        await waitForClaimCancel('wallet', proposalId, lifetime);
        if (scenario.claimMfa) {
          try {
            await wallet.onStepUp({ method: 'totp', async verify(code) { checkInput(code); } }, lifetime);
          } catch (error) {
            lifetime.throwIfAborted();
            if (error instanceof WalletRequestError && error.code === 'wallet_request_rejected') {
              throw new SpendingSignatureRejectedError(proposalId, error);
            }
            throw error;
          }
          await verifyCheckpoint?.(operation, lifetime);
          await waitForClaimCancel('verified', proposalId, lifetime);
        }
        if (scenario.expireClaim === 'before') throw new ReviewExpiredError('review_expired', proposalId);
        countPrompt('claim');
        await waitForClaimCancel('signer', proposalId, lifetime);
        if (scenario.lostWalletReply) {
          const failure = Object.assign(new Error('Connection expired: private fixture'), { code: 5000 });
          throw new BaseError('Wallet call failed', { cause: new UserRejectedRequestError(failure) });
        }
        if (scenario.walletCheck === 'after') throw new PilotError(
          'Could not read the accounts connected to your Dynamic wallet. Check the status of any pending request before signing again.');
        if (scenario.expireClaim === 'resume') {
          retained = proposalId;
          throw new ApprovalPublicationError(proposalId, new Error('Lost response'));
        }
        if (scenario.expireClaim === 'after') throw new ReviewExpiredError('review_expired');
        await submit(lifetime, progress);
        throw new Error('Lost Miden reply');
      }
      if (operation.nonce === 3) {
        if (scenario.outcome === 'unproved') throw new Error('private fixture proof');
        await submit(lifetime, progress);
        if (scenario.outcome === 'lost') throw new Error('private fixture reply');
        return;
      }
      await wallet.onStepUp({ method: 'totp', async verify(code) {
        const attempt = ++scenario.challenges;
        checkInput(code);
        if (attempt === 1) await hold('lateResponse');
        else if (attempt === 2) throw new PilotError('Synthetic response timeout');
      } }, lifetime);
      lifetime.throwIfAborted();
      wallet.onSignature();
      scenario.signatures++;
      if (scenario.outcome === 'unpublished') {
        retained = proposalId;
        throw new ApprovalPublicationError(proposalId, new Error('Lost response'));
      }
      progress('proving');
      await hold('finishProof');
      await submit(lifetime, progress);
      await hold('finishSubmission');
      pending = true;
      throw new PilotError('Synthetic submission error');
    },
    async resumeSignedApproval(proposalId, lifetime, progress) {
      lifetime.throwIfAborted();
      if (retained !== proposalId || proving !== 'local') throw new Error('Unexpected resume');
      if (scenario.expireClaim === 'resume') throw new ReviewExpiredError('review_expired');
      if (++scenario.resumes === 1) throw new LocalProverUnavailableError();
      progress('proving');
      await submit(lifetime, progress);
    },
    async retryProof(lifetime, progress) {
      delete scenario.outcome;
      await submit(lifetime, progress);
    },
  };
}
