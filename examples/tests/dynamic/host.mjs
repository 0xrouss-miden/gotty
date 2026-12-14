// Simulate the adapter callbacks at the demo boundary. No wallet or MFA service
// participates in this test. A live sandbox is still required for policy checks.
import { PilotError } from '@gotty/miden/miden/errors';
export { ApprovalPublicationError, GuardianSessionEndedError, PilotError } from '@gotty/miden/miden/errors';
export { formatAmount, parseAmount } from '@gotty/miden/miden/amount';

const id = '0x' + '22'.repeat(15);
const tokenId = '0x' + '33'.repeat(15);
const word = number => '0x' + number.toString(16).padStart(64, '0');
const note = { id: word(21), visibility: 'public', amount: 10000n, faucetId: tokenId, sender: id };
const selection = [{ id: 'wallet', address: '0x' + '11'.repeat(20) }];
export const user = { id: 'fixture', email: 'wallet@example.invalid', verifiedCredentials: [] };
const client = { user };
export const useDynamicClient = () => client;
export const useGetWalletAccounts = () => ({ data: selection });
export const embeddedEvmWallets = () => selection;
export const ensureEmbeddedWallets = async () => selection;
export const requireDynamicUser = () => user;
export const fromDynamicWallet = callbacks => callbacks;
export const midenTestnet = { tokenId, proverUrl: 'https://prover.example' };

function unsupported() { throw new Error('Unexpected sign-in attempt'); }
export { unsupported as refreshAuth, unsupported as sendEmailOTP, unsupported as verifyOTP,
  unsupported as externalEvmWallet, unsupported as WalletLogin };
export class UserRejectedError extends Error {}

const scenario = window.signing = { signatures: 0, submissions: 0, challenges: 0, attempts: 0 };
const hold = name => new Promise(resolve => { scenario[name] = resolve; });

export async function connectMiden({ wallet, proving, signal, onProgress, onOperationUpdate }) {
  if (scenario.verifyConnection) {
    for (const stage of [undefined, 'guardian', 'recovery']) {
      if (stage) onProgress(stage);
      let sent = false;
      await wallet.onStepUp({ method: 'email', async send() { sent = true; }, async verify() {
        if (!sent) throw new Error('Expected email verification');
      } }, signal);
      signal.throwIfAborted();
      wallet.onSignature();
      scenario.signatures++;
    }
  } else onProgress('guardian');
  let pending = false;
  let operation;
  return {
    id, address: id, tokenId, signal, proving, recovered: true,
    watchAccount: () => () => {}, async close() {}, cancelReview() {},
    async refresh() {
      return { balance: 0n, notes: [note], history: [], pending, syncHeight: pending ? 131 : 105,
        guardian: { nonce: 1 }, account: { id, assets: [], nonce: 1n, commitment: word(101) } };
    },
    async getOperationStatus(handle) { return { status: handle.txId ? 'pending' : 'unknown' }; },
    async prepareClaim(noteId) {
      if (noteId !== note.id || pending) throw new Error('Unexpected claim');
      operation = { version: 1, network: 'testnet', accountId: id, guardianCommitment: word(101),
        proposalId: word(++scenario.attempts), nonce: 2, scanFrom: 98, approvalExpiresAt: 130 };
      return { kind: 'claim', id: operation.proposalId, operation, noteId, amount: note.amount,
        visibility: 'public', faucetId: tokenId, feeFaucetId: tokenId, fee: 126n, expiresAt: 130 };
    },
    async authorize(proposalId, lifetime, progress) {
      if (proposalId !== operation.proposalId) throw new Error('Wrong approval');
      await onOperationUpdate(operation, lifetime);
      await wallet.onStepUp({ method: 'totp', async verify() {
        const attempt = ++scenario.challenges;
        if (attempt === 1) await hold('lateResponse');
        else if (attempt === 2) throw new PilotError('Synthetic response timeout');
      } }, lifetime);
      lifetime.throwIfAborted();
      wallet.onSignature();
      scenario.signatures++;
      progress('proving');
      await hold('finishProof');
      await onOperationUpdate({ ...operation, txId: word(99), txExpiresAt: 127 }, lifetime);
      progress('submitting');
      scenario.submissions++;
      await hold('finishSubmission');
      pending = true;
      throw new PilotError('Synthetic submission error');
    },
  };
}
