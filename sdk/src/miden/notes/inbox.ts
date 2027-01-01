import type { SavedNetwork } from '../deployment.ts';
import type { MidenSession } from '../../index.ts';
import { sessionSignal } from '../../lifetime.ts';
import type { FungibleAmount, NonFungibleAsset } from '../account/types.ts';
import { PilotError } from '../errors.ts';
import type { ProvingMode } from '../proving/policy.ts';

/** A private P2ID in this account's store. Keep noteBytes confidential. */
export type PrivateInboxNote = SavedNetwork & Readonly<{
  noteId: string;
  senderId: string;
  recipientId: string;
  noteBytes: Uint8Array;
}> & (
  | Readonly<{ kind: 'fungible'; assets: readonly FungibleAmount[] }>
  | Readonly<{ kind: 'nonFungible'; asset: NonFungibleAsset }>
);

type InboxReader = (signal: AbortSignal) => Promise<readonly PrivateInboxNote[]>;
const readers = new WeakMap<object, InboxReader>();

export function registerPrivateInbox(session: object, read: InboxReader) {
  readers.set(session, read);
}

/** Sync Note Transport and read supported private payments for the selected account.
 * The bytes stay out of account snapshots. Verify the terms before preparing a claim.
 */
export async function getPrivateNoteInbox<Mode extends ProvingMode>(
  session: MidenSession<Mode>, { signal }: { signal?: AbortSignal } = {},
): Promise<readonly PrivateInboxNote[]> {
  const read = readers.get(session);
  if (!read) throw new PilotError('Use the original session returned by this SDK to read its private notes.');
  return read(sessionSignal(session.signal, signal));
}
