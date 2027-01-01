import { sessionSignal, whileActive } from '../../lifetime.ts';
import { listFungibleNotes } from '../account/assets.ts';
import { accountId, assetId } from '../address.ts';
import { recordScope } from '../deployment.ts';
import { validateAmount } from '../amount.ts';
import { AccountConflictError, PilotError } from '../errors.ts';
import type { ConfirmPrivateDisclosure, PrivateNoteDisclosure } from '../notes/types.ts';
import { bindOption, type Preparation } from '../proposals/preparation.ts';
import { busyReview } from '../proposals/selection.ts';
import type { ProvingMode } from '../proving/policy.ts';
import { reviewPayment } from './review.ts';
import { readSendOptions, type SendOptions } from './send-options.ts';
import type { Review } from './types.ts';

export async function prepareSend<Mode extends ProvingMode>(io: Preparation<Mode>,
  value: string | SendOptions<Mode>, amount?: string): Promise<Review> {
  const input = readSendOptions(value, amount, io.config.tokenDecimals);
  const caller = input.signal;
  const signal = sessionSignal(io.authority.signal, caller);
  const check = () => io.check(signal);
  check();
  const reusePendingProposal = input.reusePendingProposal !== false;
  const scoped = caller !== undefined || !reusePendingProposal;
  const prepare = async () => {
    check();
    if (scoped && io.transactions.pending) throw new AccountConflictError('account_busy');
    const recipientId = accountId(input.to.trim(), io.config.network);
    if (recipientId === io.id) throw new PilotError('Enter a different Miden account address.');
    const units = validateAmount(input.amount);
    const faucetId = input.faucetId === undefined ? io.tokenId : assetId(input.faucetId, io.config.network);
    const retained = io.approvals.retained?.intent;
    if (retained && (retained.kind !== 'send' || retained.recipient !== recipientId || retained.faucetId !== faucetId ||
        retained.reclaimAtBlock !== undefined || retained.amount !== units || retained.visibility !== input.visibility)) {
      throw busyReview(true);
    }
    if (input.visibility === 'private') {
      const { saveNoteFile, confirmDisclosure } = input;
      await confirmPrivate(io, 'send', recipientId, faucetId, units, confirmDisclosure, undefined, signal);
      check();
      return reviewPayment(io, {
        kind: 'send', recipient: recipientId, faucetId, amount: units, visibility: 'private', saveNoteFile,
      }, reusePendingProposal, caller);
    }
    return reviewPayment(io, {
      kind: 'send', recipient: recipientId, faucetId, amount: units, visibility: 'public',
    }, reusePendingProposal, caller);
  };
  return io.prepareNote(signal, prepare, caller ? 'exclusive' : reusePendingProposal ? 'reopen-send' : 'replace-unsigned', scoped);
}

export function prepareClaim<Mode extends ProvingMode>(io: Preparation<Mode>, noteId: string,
  options: { faucetId?: string; confirmDisclosure?: ConfirmPrivateDisclosure<Mode> } = {}): Promise<Review> {
  const { faucetId: requested, confirmDisclosure } = options;
  const confirm = confirmDisclosure && bindOption(options, confirmDisclosure);
  return io.prepareReview(async () => {
    const faucetId = requested === undefined ? io.tokenId : assetId(requested, io.config.network);
    (await io.client.syncChain()).free?.();
    const complete = await io.accountState.importFoundNotes();
    const note = (await listFungibleNotes(io.client, io.id)).find(item => item.id === noteId && item.faucetId === faucetId);
    if (!note) throw new PilotError(complete ? 'This note is no longer available. Refresh your balance.'
      : 'Gotty is still looking for earlier payments. Try again in a moment.');
    if (note.visibility === 'private') await confirmPrivate(io, 'claim', io.id, note.faucetId, note.amount, confirm, note.id);
    return reviewPayment(io, { kind: 'claim', note });
  });
}

async function confirmPrivate<Mode extends ProvingMode>(io: Preparation<Mode>,
  action: 'send' | 'claim', recipientId: string, faucetId: string, amount: bigint, confirm?: ConfirmPrivateDisclosure<Mode>,
  noteId?: string, signal = io.authority.signal) {
  const disclosure: PrivateNoteDisclosure<Mode> = {
    ...recordScope(io.config.network), action, accountId: io.id, recipientId, faucetId, amount, noteId,
    guardian: { url: io.config.guardianUrl, receives: action === 'send' ? 'payment-details-and-salt' : 'full-input-note' },
    prover: { ...io.config.prover },
    rpc: { url: io.config.rpcUrl, receives: 'sync-queries-and-proven-transaction',
      noteLookup: action === 'send' ? 'output-note-id' : 'input-note-id-if-needed' },
    validators: { receives: 'transaction-inputs' },
  };
  if (typeof confirm !== 'function' || await whileActive(signal, () => confirm(disclosure, signal)) !== true) {
    throw new PilotError('Permission is required before sharing private note data with the selected providers.');
  }
  await io.config.verifyNetwork?.(signal);
  io.check(signal);
}
