import { NoteFile } from '@miden-sdk/miden-sdk';
import { sessionSignal } from '../../lifetime.ts';
import { accountId } from '../address.ts';
import { validateAmount } from '../amount.ts';
import { AccountConflictError, PilotError, RecallUnavailableError } from '../errors.ts';
import { validateReclaimAtBlock } from '../notes/recallable.ts';
import { storedNoteStatus } from '../notes/stored.ts';
import { rpcTip } from '../operation-recovery/chain.ts';
import { readOperationHandle } from '../operation-recovery/handle.ts';
import { readRecallableFunding } from '../operation-recovery/recallable-output.ts';
import type { Preparation } from '../proposals/preparation.ts';
import { reviewPayment } from './review.ts';
import type { RecallOptions, RecallReview, RecallableSendOptions, RecallableSendReview } from './types.ts';

const recallableSendFields = new Set(['to', 'amount', 'reclaimAtBlock', 'signal']);

export async function prepareRecallableSend(io: Preparation, options: RecallableSendOptions): Promise<RecallableSendReview> {
  if (!options || typeof options !== 'object') throw new PilotError('Supply the public payment terms.');
  const prototype = Object.getPrototypeOf(options);
  if ((prototype !== null && prototype !== Object.prototype) || 'visibility' in options || 'faucetId' in options ||
      Reflect.ownKeys(options).some(key => typeof key !== 'string' || !recallableSendFields.has(key))) {
    throw new PilotError('prepareRecallableSend accepts only to, amount, reclaimAtBlock and signal in a plain options object for a public fee-token payment.');
  }
  const { to, amount, reclaimAtBlock, signal: caller } = options;
  const signal = sessionSignal(io.authority.signal, caller);
  const check = () => io.check(signal);
  check();
  const recipient = accountId(typeof to === 'string' ? to.trim() : '', io.config.network), units = validateAmount(amount);
  if (recipient === io.id) throw new PilotError('Enter a different Miden account address.');
  const height = validateReclaimAtBlock(reclaimAtBlock);
  return io.prepareNote(signal, async () => {
    if (io.transactions.pending) throw new AccountConflictError('account_busy');
    validateReclaimAtBlock(height, await rpcTip(io.rpc));
    check();
    return reviewPayment(io, { kind: 'send', visibility: 'public', recipient, amount: units,
      faucetId: io.tokenId, reclaimAtBlock: height }, false, caller);
  });
}

export async function prepareRecall(io: Preparation,
  { operation: saved, noteId: expectedNoteId, signal: caller }: RecallOptions): Promise<RecallReview> {
  const signal = sessionSignal(io.authority.signal, caller);
  const check = () => io.check(signal);
  check();
  const operation = readOperationHandle(saved, io.id, io.accountState.guardianCommitment, io.config.network);
  if (typeof expectedNoteId !== 'string' || !/^0x[0-9a-f]{64}$/i.test(expectedNoteId)) throw new PilotError('Supply the original payment note ID.');
  const noteId = expectedNoteId.toLowerCase();
  return io.prepareNote(signal, async () => {
    if (io.transactions.pending) throw new AccountConflictError('account_busy');
    const funded = await readRecallableFunding(io.guardian, io.rpc, operation, noteId, io.tokenId, check);
    check();
    if (funded.status === 'unavailable') {
      const error = new RecallUnavailableError(noteId, { reason: 'unverified' });
      if ('cause' in funded) Object.defineProperty(error, 'cause', { value: funded.cause, writable: true, configurable: true });
      throw error;
    }
    if (funded.status === 'spent') throw new RecallUnavailableError(noteId, { reason: 'spent' });
    if (funded.status === 'tooEarly') throw new RecallUnavailableError(noteId, {
      reason: 'too-early', reclaimAtBlock: funded.reclaimAtBlock, observedTip: funded.observedTip,
    });
    const existing = await io.client.notes.get(noteId);
    try {
      check();
      const status = storedNoteStatus(existing, noteId);
      if (status === 'consumed') throw new RecallUnavailableError(noteId, { reason: 'spent' });
      if (!status) {
        const file = NoteFile.deserialize(funded.authenticatedNoteFile);
        try {
          const imported = await io.client.notes.import(file);
          check();
          if (imported !== noteId) throw new PilotError('Miden imported a different payment note.');
        } finally { file.free?.(); }
      }
    } finally { existing?.free?.(); }
    const { recipientId, reclaimAtBlock, txId, block, amount, faucetId } = funded;
    return reviewPayment(io, { kind: 'claim', requireV2: true, note: { id: noteId }, authenticated: funded.input,
      assets: [{ faucetId, amount }], recall: { recipientId, reclaimAtBlock, txId, block, amount, faucetId } }, false, caller);
  });
}
