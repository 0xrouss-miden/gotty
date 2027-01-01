import type { Account } from '@miden-sdk/miden-sdk';
import { matchesRecordScope, recordScope } from '../deployment.ts';
import { sessionSignal, whileActive } from '../../lifetime.ts';
import { accountId } from '../address.ts';
import { AccountConflictError, PilotError } from '../errors.ts';
import type { PrivateFungibleNoteFile, PrivateNonFungibleNoteFile } from '../notes/types.ts';
import type { OperationHandle } from '../operation-recovery/types.ts';
import { readCreationApproval, restoreCreation } from '../proposals/creation.ts';
import type { ReviewedProposal } from '../proposals/local.ts';
import { bindOption, operationFor, type Preparation } from '../proposals/preparation.ts';
import type { PrivateSendIntent } from '../proposals/selection.ts';
import type { ProvingMode } from '../proving/policy.ts';
import {
  buildPrivateFungibleSendProposal, copyPrivateFungibleSendFile, normalizeFungibleSendAssets,
  restorePrivateFungibleSendProposal,
} from './fungible-send.ts';
import {
  buildPrivateNonFungibleSendProposal, copyPrivateNonFungibleSendFile, normalizeNonFungibleSendAsset,
  restorePrivateNonFungibleSendProposal,
} from './non-fungible-send.ts';
import type {
  PrivateFungibleSendDisclosure, PrivateFungibleSendOptions, PrivateFungibleSendReview, PrivateNonFungibleSendOptions,
  PrivateNonFungibleSendReview, RestoreSignedPrivateFungibleSendOptions, RestoreSignedPrivateNonFungibleSendOptions,
} from './types.ts';

type SendTerms = Pick<PrivateFungibleNoteFile, 'assets'> | Pick<PrivateNonFungibleNoteFile, 'asset'>;
type SendFile = PrivateFungibleNoteFile | PrivateNonFungibleNoteFile;
type SendReview<T extends SendTerms> = Omit<PrivateFungibleSendReview, 'assets'> & T;
type SendProposal<F extends SendFile> = {
  draft: ReviewedProposal; requestBytes: Uint8Array; file: F; boundBlock: number; expiresAt: number; fee: bigint;
};
type PrivateSendSource<F extends SendFile> = {
  build: (local: Account, nonce: number) => Promise<SendProposal<F>>;
  copyFile: (file: F) => F;
  saveNoteFile?: (file: F, signal: AbortSignal) => Promise<void>;
} | {
  operation: OperationHandle;
  restore: (local: Account, nonce: number, summary: string) => Promise<SendProposal<F>>;
};

export async function preparePrivateFungibleSend<Mode extends ProvingMode>(io: Preparation<Mode>,
  options: PrivateFungibleSendOptions<Mode>): Promise<PrivateFungibleSendReview> {
  const { to, assets, saveNoteFile, confirmDisclosure, signal } = options;
  const recipient = accountId(to, io.config.network), terms = { assets: normalizeFungibleSendAssets(assets, io.config.network) };
  return openPrivateSend(io, recipient, terms, bindOption(options, confirmDisclosure), signal, {
    saveNoteFile: saveNoteFile && bindOption(options, saveNoteFile), copyFile: copyPrivateFungibleSendFile,
    build: (local, nonce) => buildPrivateFungibleSendProposal(io.client, io.account, local, nonce, recipient, terms.assets, io.tokenId) });
}

export async function preparePrivateNonFungibleSend<Mode extends ProvingMode>(io: Preparation<Mode>,
  options: PrivateNonFungibleSendOptions<Mode>): Promise<PrivateNonFungibleSendReview> {
  const { to, asset, saveNoteFile, confirmDisclosure, signal } = options;
  const recipient = accountId(to, io.config.network), terms = { asset: normalizeNonFungibleSendAsset(asset, io.config.network) };
  return openPrivateSend(io, recipient, terms, bindOption(options, confirmDisclosure), signal, {
    saveNoteFile: saveNoteFile && bindOption(options, saveNoteFile), copyFile: copyPrivateNonFungibleSendFile,
    build: (local, nonce) => buildPrivateNonFungibleSendProposal(io.client, io.account, local, nonce, recipient, terms.asset, io.tokenId) });
}

export async function restoreSignedPrivateFungibleSend<Mode extends ProvingMode>(io: Preparation<Mode>,
  options: RestoreSignedPrivateFungibleSendOptions<Mode>): Promise<PrivateFungibleSendReview> {
  const { operation, file } = readPrivateSendBackup(io, options.operation, options.file, copyPrivateFungibleSendFile);
  return openPrivateSend(io, file.recipientId, { assets: file.assets }, bindOption(options, options.confirmDisclosure), options.signal, {
    operation,
    restore: (local, nonce, summary) => restorePrivateFungibleSendProposal(io.client, io.account, local, nonce, file, summary, io.tokenId) });
}

export async function restoreSignedPrivateNonFungibleSend<Mode extends ProvingMode>(io: Preparation<Mode>,
  options: RestoreSignedPrivateNonFungibleSendOptions<Mode>): Promise<PrivateNonFungibleSendReview> {
  const { operation, file } = readPrivateSendBackup(io, options.operation, options.file, copyPrivateNonFungibleSendFile);
  return openPrivateSend(io, file.recipientId, { asset: file.asset }, bindOption(options, options.confirmDisclosure), options.signal, {
    operation,
    restore: (local, nonce, summary) => restorePrivateNonFungibleSendProposal(io.client, io.account, local, nonce, file, summary, io.tokenId) });
}

function readPrivateSendBackup<F extends SendFile>(io: Preparation, saved: OperationHandle, original: F, copy: (file: F, bound: number, network?: import('../network.ts').MidenNetworkName) => F) {
  const operation = readCreationApproval(io, saved);
  if (!matchesRecordScope(original, operation.network)) throw new PilotError('This private note backup belongs to a different network.');
  const file = copy(original, operation.scanFrom, io.config.network);
  if (file.senderId !== io.id || file.proposalId !== operation.proposalId) {
    throw new PilotError('The note backup does not match the sender account or proposal. Choose the original sender backup for this payment.');
  }
  return { operation, file };
}

function openPrivateSend<Mode extends ProvingMode, T extends SendTerms, F extends SendFile>(io: Preparation<Mode>, recipientId: string, terms: T,
  confirm: (details: Omit<PrivateFungibleSendDisclosure<Mode>, 'assets'> & T, signal: AbortSignal) => boolean | Promise<boolean>,
  caller: AbortSignal | undefined, source: PrivateSendSource<F>): Promise<SendReview<T>> {
  const save = 'build' in source ? source.saveNoteFile : undefined;
  if (save !== undefined && typeof save !== 'function') throw new PilotError('Supply saveNoteFile as a function or leave it out.');
  const signal = sessionSignal(io.authority.signal, caller);
  const check = () => io.check(signal);
  check();
  if (recipientId === io.id) throw new PilotError('Enter a different Miden account address.');
  return io.prepareNote(signal, async () => {
    check();
    if (io.transactions.pending) throw new AccountConflictError('account_busy');
    const disclosure: Omit<PrivateFungibleSendDisclosure<Mode>, 'assets'> = {
      ...recordScope(io.config.network), action: 'send', accountId: io.id, recipientId,
      guardian: { url: io.config.guardianUrl, receives: 'full-private-note-and-signed-summary' },
      prover: { ...io.config.prover },
      rpc: { url: io.config.rpcUrl, receives: 'sync-queries-and-proven-transaction' },
      validators: { receives: 'transaction-inputs' },
    };
    if (typeof confirm !== 'function' || await whileActive(signal, () => confirm({ ...disclosure, ...terms }, signal)) !== true) {
      throw new PilotError('Permission is required before preparing the private transfer.');
    }
    await io.config.verifyNetwork?.(signal);
    check();
    const { draft, file, requestBytes, boundBlock, expiresAt, fee } = await io.accountState.withReadyAccount(signal, ({ nonce, local }) =>
      'build' in source
        ? source.build(local, nonce + 1)
        : restoreCreation(io, source.operation, nonce + 1, signal, summary => source.restore(local, nonce + 1, summary)));
    check();
    const operation = operationFor(io, draft.proposal, boundBlock, expiresAt);
    const details: Omit<PrivateFungibleSendReview, 'assets'> = { kind: 'send', visibility: 'private', id: draft.proposal.id,
      operation, senderId: io.id, recipientId: file.recipientId, noteId: file.noteId, fee, feeFaucetId: io.tokenId, expiresAt };
    const review: SendReview<T> = { ...details, ...terms };
    Object.freeze(review);
    const rawProposalType = 'asset' in terms ? 'private_non_fungible_send' : 'private_fungible_send';
    const intent: PrivateSendIntent = 'build' in source
      ? { kind: 'private-send', rawProposalType, requestBytes, restored: false, saveNoteFile: save && (signal => save({ ...source.copyFile(file), ...recordScope(operation.network) }, signal)) }
      : { kind: 'private-send', rawProposalType, requestBytes, restored: true };
    io.approvals.stage({ draft, review, intent }, caller);
    return review;
  });
}
