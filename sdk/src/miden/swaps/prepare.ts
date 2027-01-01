import { matchesRecordScope, recordScope } from '../deployment.ts';
import { sessionSignal, whileActive } from '../../lifetime.ts';
import { readBalance } from '../account/assets.ts';
import { AccountConflictError, InsufficientBalanceError, PilotError } from '../errors.ts';
import { readCreationApproval, restoreCreation } from '../proposals/creation.ts';
import { bindOption, operationFor, proposalFor, type Preparation } from '../proposals/preparation.ts';
import { verifyInputProposal, type MakerSource } from '../proposals/selection.ts';
import type { ProvingMode } from '../proving/policy.ts';
import { verifyPaymentAccount } from '../transactions/account-effects.ts';
import { copyOfferFiles, swapAsset } from './files.ts';
import { buildSwapOfferProposal, restoreSwapOfferProposal } from './maker.ts';
import { authenticateSwapOffer, reviewSwapEffects } from './offer.ts';
import { readSwapBackupTerms } from './return.ts';
import type {
  RestoreSwapOfferOptions, SwapAsset, SwapFillOptions, SwapFillReview, SwapOfferOptions, SwapOfferReview,
} from './types.ts';

export async function prepareSwapOffer<Mode extends ProvingMode>(io: Preparation<Mode>,
  options: SwapOfferOptions<Mode>): Promise<SwapOfferReview> {
  const caller = options.signal, signal = sessionSignal(io.authority.signal, caller);
  io.check(signal);
  const offer = swapAsset(options.offer, io.config.network), request = swapAsset(options.request, io.config.network);
  const saveOfferFiles = bindOption(options, options.saveOfferFiles);
  const confirmDisclosure = bindOption(options, options.confirmDisclosure);
  return io.prepareNote(signal, async () => {
    if (caller && io.transactions.pending) throw new AccountConflictError('account_busy');
    if (typeof saveOfferFiles !== 'function') throw new PilotError('Choose where to save the offer and its return before signing.');
    await confirmOffer(io, offer, request, confirmDisclosure, signal);
    const built = await io.accountState.withReadyAccount(signal, ({ nonce, local }) =>
      buildSwapOfferProposal(io.client, io.account, local, nonce + 1, offer, request, io.tokenId));
    return stageOffer(io, built, { restored: false, saveOfferFiles }, caller);
  }, caller ? 'exclusive' : 'replace-unsigned');
}

export async function restoreSwapOffer<Mode extends ProvingMode>(io: Preparation<Mode>,
  options: RestoreSwapOfferOptions<Mode>): Promise<SwapOfferReview> {
  const caller = options.signal, signal = sessionSignal(io.authority.signal, caller);
  io.check(signal);
  const operation = readCreationApproval(io, options.operation);
  const files = copyOfferFiles(options.files, io.config.network);
  if (!matchesRecordScope(files, operation.network)) throw new PilotError('This swap backup belongs to a different network.');
  const confirmDisclosure = bindOption(options, options.confirmDisclosure);
  return io.prepareNote(signal, async () => {
    if (caller && io.transactions.pending) throw new AccountConflictError('account_busy');
    if (files.makerId !== io.id || files.proposalId !== operation.proposalId) {
      throw new PilotError('The offer backup does not match the maker account or proposal. Choose the original maker backup for this offer.');
    }
    const { offer, request } = readSwapBackupTerms(io.id, files, operation.scanFrom);
    await confirmOffer(io, offer, request, confirmDisclosure, signal);
    return io.accountState.withReadyAccount(signal, async ({ nonce, local }) => {
      const built = await restoreCreation(io, operation, nonce + 1, signal, summary =>
        restoreSwapOfferProposal(io.client, io.account, local, operation.nonce, files, summary, io.tokenId));
      return stageOffer(io, built, { restored: true }, caller);
    });
  }, caller ? 'exclusive' : 'replace-unsigned');
}

async function confirmOffer<Mode extends ProvingMode>(io: Preparation<Mode>, offer: SwapAsset, request: SwapAsset,
  confirm: SwapOfferOptions<Mode>['confirmDisclosure'], signal: AbortSignal) {
  if (offer.faucetId === request.faucetId) throw new PilotError('Choose two different fungible assets for the swap.');
  if (typeof confirm !== 'function' || await whileActive(signal, () => confirm({
    ...recordScope(io.config.network), action: 'swap-offer', accountId: io.id, offer, request,
    guardian: { url: io.config.guardianUrl, receives: 'full-private-offer-and-signed-summary' },
    rpc: { url: io.config.rpcUrl, receives: 'sync-queries-and-proven-transaction' },
    prover: { ...io.config.prover }, validators: { receives: 'transaction-inputs' },
  }, signal)) !== true) throw new PilotError('Permission is required before sharing the private offer.');
  await io.config.verifyNetwork?.(signal);
  io.check(signal);
}

function stageOffer(io: Preparation, built: Awaited<ReturnType<typeof buildSwapOfferProposal>>, source: MakerSource, caller?: AbortSignal): SwapOfferReview {
  io.check(caller);
  const { draft, files, requestBytes, boundBlock, expiresAt, fee } = built;
  const operation = operationFor(io, draft.proposal, boundBlock, expiresAt);
  const review: SwapOfferReview = Object.freeze({ kind: 'swap-offer', id: draft.proposal.id, operation, makerId: io.id,
    noteId: files.noteId, offer: files.offer, request: files.request, fee, feeFaucetId: io.tokenId, expiresAt });
  io.approvals.stage({ draft, review, intent: { kind: 'swap-offer', files: { ...files, ...recordScope(operation.network) }, requestBytes, ...source } }, caller);
  return review;
}

export async function prepareSwapFill<Mode extends ProvingMode>(io: Preparation<Mode>,
  input: SwapFillOptions<Mode>): Promise<SwapFillReview> {
  const { noteId, noteBytes, confirmDisclosure, signal: caller, reusePendingProposal = true } = input;
  const signal = sessionSignal(io.authority.signal, caller);
  const scoped = caller !== undefined || !reusePendingProposal;
  const check = () => io.check(signal);
  check();
  const options = { noteId, noteBytes: Uint8Array.from(noteBytes), confirmDisclosure: bindOption(input, confirmDisclosure) };
  const prepare = async () => {
    check();
    // Reconcile an earlier attempt with its own handle, outside a new order's disclosure.
    if (scoped && io.transactions.pending) throw new AccountConflictError('account_busy');
    const offer = await authenticateSwapOffer(io.client, io.rpc, io.config, io.id, options, signal);
    check();
    const intent = { kind: 'swap-fill', offer } as const;
    return io.accountState.withReadyAccount(signal, async ({ nonce, local, localCommitment }) => {
      if (readBalance(local, offer.pay.faucetId) < offer.pay.amount) {
        throw new InsufficientBalanceError('asset', 'Insufficient balance for the requested swap asset.');
      }
      const { draft, summary } = await proposalFor(io, intent, nonce, localCommitment, reusePendingProposal, signal);
      try {
        check();
        const { proposal } = draft;
        const { boundBlockNum, expiresAt } = await verifyInputProposal(io.client, io.authority.signer, offer.noteId, proposal, summary, check);
        check();
        verifyPaymentAccount(summary, local, 'swap-fill');
        const fee = reviewSwapEffects(summary, io.id, io.tokenId, offer);
        const nativeChange = (offer.receive.faucetId === io.tokenId ? offer.receive.amount : 0n) -
          (offer.pay.faucetId === io.tokenId ? offer.pay.amount : 0n);
        if (readBalance(local, io.tokenId) + nativeChange < fee) throw new InsufficientBalanceError('fee', 'Insufficient native balance to pay the transaction fee.');
        const operation = operationFor(io, proposal, boundBlockNum, expiresAt);
        const review: SwapFillReview = Object.freeze({
          kind: 'swap-fill', id: proposal.id, operation, noteId: offer.noteId, makerId: offer.makerId,
          pay: offer.pay, receive: offer.receive, paybackNoteId: offer.paybackNoteId, paybackVisibility: 'private',
          fee, feeFaucetId: io.tokenId, expiresAt,
        });
        io.approvals.stage({ draft, review, intent }, caller);
        return review;
      } finally { summary.free?.(); }
    });
  };
  return io.prepareNote(signal, prepare, scoped ? 'exclusive' : 'replace-unsigned', scoped);
}
