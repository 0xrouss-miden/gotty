import { AccountId, NoteScript, NoteTag, NoteType, type Note, type TransactionSummary } from '@miden-sdk/miden-sdk';
import type { FungibleAmount, NonFungibleAsset } from '../account/types.ts';
import { PilotError } from '../errors.ts';
import { matchesSerializedBytes, withNativeHandles, type OwnNativeHandle } from '../native-handles.ts';
import { reviewFungibleEffects, reviewNonFungibleSendEffects } from './vault-effects.ts';

/** An approval requires the full output. A canonical receipt may use Miden's commitment to the original note. */
function privateOutputId(summary: TransactionSummary, note: Note, senderId: string, allowReduced: boolean): string {
  return withNativeHandles(own => {
    const id = own(note.id()).toString();
    const metadata = own(note.metadata());
    const output = own(summary.outputNotes()).notes().map(own).find(item => own(item.id()).toString() === id);
    if (!output || metadata.noteType() !== NoteType.Private || own(metadata.sender()).toString() !== senderId) {
      throw new PilotError('The proposed output differs from the private payment.');
    }
    const full = output.intoFull();
    if (full ? !matchesSerializedBytes(own(full), note.serialize()) : !allowReduced) {
      throw new PilotError('The full private output differs from the original payment note.');
    }
    return id;
  });
}

export function verifyPrivateFungibleOutput(summary: TransactionSummary, note: Note, senderId: string,
  assets: readonly FungibleAmount[], feeFaucetId: string, allowReduced = false): bigint {
  return reviewFungibleEffects(summary, { accountId: senderId, feeFaucetId, outputId: privateOutputId(summary, note, senderId, allowReduced),
    changes: assets.map(({ faucetId, amount }) => [faucetId, -amount]) });
}

/** Without a saved copy, the file can only come from the note inside the summary that Guardian keeps. */
export function requireFullOutput(summary: TransactionSummary, noteId: string): void {
  withNativeHandles(own => {
    const output = own(summary.outputNotes()).notes().map(own).find(item => own(item.id()).toString() === noteId);
    const note = output?.intoFull();
    if (!note) throw new PilotError('This pending payment cannot be delivered without a saved copy of its note. Pass saveNoteFile, or reusePendingProposal: false for a new payment.');
    own(note);
  });
}

/** Require a standard P2ID and return the account that can claim it. */
export function readPrivateTarget(note: Note, own: OwnNativeHandle): string {
  const recipient = own(note.recipient()), metadata = own(note.metadata());
  const items = own(recipient.storage()).items().map(own);
  if (own(own(recipient.script()).root()).toHex() === own(own(NoteScript.p2id()).root()).toHex() &&
      items.length === 4 && items[2].asInt() === 0n && items[3].asInt() === 0n && !note.attachments().map(own).length) {
    const target = own(AccountId.fromPrefixSuffix(items[1], items[0]));
    if (own(metadata.tag()).asU32() === own(NoteTag.withAccountTarget(target)).asU32()) return target.toString();
  }
  throw new PilotError('The private output must be a standard P2ID tagged for its recipient.');
}

export function verifyPrivateNonFungibleOutput(summary: TransactionSummary, note: Note, senderId: string,
  asset: NonFungibleAsset, feeFaucetId: string, allowReduced = false): bigint {
  const outputId = privateOutputId(summary, note, senderId, allowReduced);
  withNativeHandles(own => readPrivateTarget(note, own));
  return reviewNonFungibleSendEffects(summary, note, { accountId: senderId, feeFaucetId, outputId, asset });
}
