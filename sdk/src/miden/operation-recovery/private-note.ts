import { NoteType, type Note } from '@miden-sdk/miden-sdk';
import type { GuardianHttpClient } from '@openzeppelin/guardian-client';
import { describeAsset } from '../account/assets.ts';
import { PilotError } from '../errors.ts';
import { withNativeHandles, type OwnNativeHandle } from '../native-handles.ts';
import { expectedNoteFile } from '../notes/private.ts';
import type { PrivateFungibleNoteFile, PrivateNonFungibleNoteFile } from '../notes/types.ts';
import { signedSummaryAnchor } from '../transactions/id.ts';
import { readPrivateTarget } from '../transactions/private-output.ts';
import { readOperationDelta } from './chain.ts';

function readTerms(note: Note, own: OwnNativeHandle) {
  const assets = own(note.assets()).assets().map(own).map(describeAsset);
  const [first] = assets;
  if (first?.kind === 'nonFungible' && assets.length === 1) {
    const { issuerId, vaultKey, value } = first;
    return { asset: Object.freeze({ issuerId, vaultKey, value }) };
  }
  return { assets: Object.freeze(assets.map(asset => {
    if (asset.kind !== 'fungible') throw new PilotError('This private note mixes assets that Gotty cannot describe.');
    return Object.freeze({ faucetId: asset.issuerId, amount: asset.amount });
  })) };
}

/** Rebuild a sent payment's file from the signed summary that Guardian keeps in the account's canonical history. */
export function privateNoteFile(guardian: GuardianHttpClient, accountId: string, nonce: number, noteId: string) {
  return readOperationDelta(guardian, { accountId, nonce }, (delta, summary, proposalId) =>
    withNativeHandles<PrivateFungibleNoteFile | PrivateNonFungibleNoteFile | null>(own => {
      if (delta.status.status !== 'canonical') return null;
      const output = own(summary.outputNotes()).notes().map(own).find(item => own(item.id()).toString() === noteId);
      if (!output) return null;
      const note = output.intoFull();
      if (!note) throw new PilotError('Guardian has only a commitment to this note. Use the file saved for this payment.');
      const metadata = own(own(note).metadata());
      if (metadata.noteType() !== NoteType.Private || own(metadata.sender()).toString() !== accountId) {
        throw new PilotError('This note is not a private payment from this account.');
      }
      const recipientId = readPrivateTarget(note, own);
      return Object.freeze({ proposalId, noteId, senderId: accountId, recipientId, ...readTerms(note, own),
        bytes: Uint8Array.from(expectedNoteFile(note, signedSummaryAnchor(summary).block, own).serialize()) });
    }));
}
