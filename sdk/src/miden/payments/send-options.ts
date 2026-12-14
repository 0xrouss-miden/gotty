import { parseAmount } from '../amount.ts';
import { PilotError } from '../errors.ts';
import type { ProvingMode } from '../proving/policy.ts';
import type { ConfirmPrivateDisclosure, SavePrivateNoteFile } from '../notes/types.ts';

export type SendOptions<Mode extends ProvingMode = 'remote'> = {
  to: string;
  amount: bigint;
  faucetId?: string;
  signal?: AbortSignal;
  /** A payment with a sender recovery block requires prepareRecallableSend. */
  reclaimAtBlock?: never;
  /** Set to false to create a fresh proposal for a separate purchase with identical terms. */
  reusePendingProposal?: boolean;
} & (
  { visibility?: 'public' } |
  { visibility: 'private'; confirmDisclosure: ConfirmPrivateDisclosure<Mode>; saveNoteFile: SavePrivateNoteFile }
);

/** Read once before queuing the review. Object spread would lose inherited visibility and cancellation. */
export function readSendOptions<Mode extends ProvingMode>(value: SendOptions<Mode> | string, decimal?: string): SendOptions<Mode> {
  if (typeof value === 'string') return { to: value, amount: parseAmount(decimal ?? ''), visibility: 'public' };
  if (!value || typeof value !== 'object') throw new PilotError('Supply the payment terms.');
  if ('reclaimAtBlock' in value) {
    throw new PilotError('Use prepareRecallableSend with an absolute recovery block for this payment.');
  }
  const { to, amount, faucetId, signal, reusePendingProposal, visibility } = value;
  const payment = { to, amount, faucetId, signal, reusePendingProposal };
  if (visibility === 'private') {
    const { saveNoteFile, confirmDisclosure } = value;
    if (typeof saveNoteFile !== 'function') throw new PilotError('Choose where to save the private note before preparing this transfer.');
    if (typeof confirmDisclosure !== 'function') throw new PilotError('Permission is required before sharing private note data with the selected providers.');
    return { ...payment, visibility, saveNoteFile: saveNoteFile.bind(value), confirmDisclosure: confirmDisclosure.bind(value) };
  }
  if (visibility !== undefined && visibility !== 'public') throw new PilotError('Choose public or private note visibility.');
  return { ...payment, visibility: 'public' };
}
