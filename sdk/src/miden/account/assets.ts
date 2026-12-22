import {
  AccountId, InputNote, NoteFile, NoteId, NoteScript, NoteTag, NoteType,
  type Account, type MidenClient, type NoteRecipient, type RpcClient, type VaultAsset,
} from '@miden-sdk/miden-sdk';
import { PilotError } from '../errors.ts';
import { nativeHandleScope, noteAssetCount, withNativeHandles, type OwnNativeHandle } from '../native-handles.ts';
import type { AccountAsset, FungibleNoteToClaim } from './types.ts';

export function describeAsset(asset: VaultAsset): AccountAsset {
  return withNativeHandles<AccountAsset>(own => {
    const issuerId = own(asset.faucetId()).toString();
    if (asset.kind() === 'fungible') return { kind: 'fungible', issuerId, amount: own(asset.asFungible()).amount() };
    return { kind: 'nonFungible', issuerId, vaultKey: own(asset.vaultKey()).toHex(), value: own(asset.intoWord()).toHex() };
  });
}

export function readBalance(account: Account, faucetId: string): bigint {
  return withNativeHandles(own => own(account.vault()).getBalance(own(AccountId.fromHex(faucetId))));
}

/** Project a synced vault to plain data before the next asynchronous read. */
export function readVault(account: Account, tokenId: string) {
  return withNativeHandles(own => {
    const vault = own(account.vault());
    const assets = vault.assets().map(own).map(describeAsset);
    return { assets, nonce: own(account.nonce()).asInt(), balance: vault.getBalance(own(AccountId.fromHex(tokenId))) };
  });
}

/** P2ID and P2IDE notes keep the account that can claim them in storage. */
function payeeMatcher(accountId: string, own: OwnNativeHandle) {
  const p2id = own(own(NoteScript.p2id()).root()).toHex();
  const p2ide = own(own(NoteScript.p2ide()).root()).toHex();
  const account = own(AccountId.fromHex(accountId));
  const suffix = own(account.suffix()).asInt(), prefix = own(account.prefix()).asInt();
  return (recipient: NoteRecipient) => withNativeHandles(keep => {
    const root = keep(keep(recipient.script()).root()).toHex();
    if (root !== p2id && root !== p2ide) return false;
    const target = root === p2ide ? 2 : 0;
    const storage = keep(recipient.storage()).items().map(keep);
    return storage[target]?.asInt() === suffix && storage[target + 1]?.asInt() === prefix;
  });
}

/**
 * Give a new session store the public notes its account can still claim. Each import costs several requests,
 * so ask the node once which notes were spent. Later blocks arrive through the normal sync.
 */
export async function importUnspentPublicNotes(
  client: MidenClient, rpc: Pick<RpcClient, 'syncNotes' | 'getNotesById' | 'getNullifierCommitHeights'>, accountId: string, check: () => void,
): Promise<void> {
  const scope = nativeHandleScope(), { own } = scope;
  try {
    const height = await client.getSyncHeight();
    check();
    // The browser RPC takes ownership of the wrappers inside each array.
    const tag = NoteTag.withAccountTarget(own(AccountId.fromHex(accountId)));
    const found = own(await rpc.syncNotes(0, height, [tag])).notes().map(own).filter(note => note.noteType() === NoteType.Public);
    check();
    if (!found.length) return;
    const missing = new Set(found.map(note => own(note.noteId()).toString()));
    const fetched = (await rpc.getNotesById([...missing].map(id => NoteId.fromHex(id)))).map(own);
    check();
    // Accounts can share a tag. Only the note's storage names its recipient.
    const isPayee = payeeMatcher(accountId, own);
    const notes = fetched.flatMap(({ noteId, note, inclusionProof }) => {
      const id = own(noteId).toString(), proof = own(inclusionProof);
      if (!note) return [];
      missing.delete(id);
      return isPayee(own(own(note).recipient())) ? [{ note, proof }] : [];
    });
    if (missing.size) throw new PilotError('Miden did not return every public note.');
    if (!notes.length) return;
    const updates = (await rpc.getNullifierCommitHeights(notes.map(({ note }) => note.nullifier()), 0)).map(own);
    check();
    const spent = new Set(updates.map(update => own(update.nullifier()).toHex()));
    for (const { note, proof } of notes) {
      if (spent.has(own(note.nullifier()).toHex())) continue;
      await client.notes.import(own(NoteFile.fromInputNote(own(InputNote.authenticated(note, proof)))));
      check();
    }
  } finally { scope.close(); }
}

/** The inbox is for the recipient. A P2IDE sender can also have a consumable note after the recovery block. */
export async function listFungibleNotes(client: MidenClient, accountId: string): Promise<FungibleNoteToClaim[]> {
  const records = await client.notes.listAvailable({ account: accountId });
  return withNativeHandles(own => {
    records.forEach(own);
    const isPayee = payeeMatcher(accountId, own);
    return records.flatMap(record => withNativeHandles<FungibleNoteToClaim[]>(keep => {
      const id = record.id();
      if (!id) return [];
      keep(id);
      const metadata = record.metadata();
      if (!metadata) return [];
      keep(metadata);
      const details = keep(record.details());
      if (!isPayee(keep(details.recipient()))) return [];
      const assets = keep(details.assets());
      if (noteAssetCount(assets) !== 1) return [];
      const [asset] = assets.fungibleAssets().map(keep);
      if (!asset) return [];
      return [{
        id: id.toString(), sender: keep(metadata.sender()).toString(), faucetId: keep(asset.faucetId()).toString(),
        amount: asset.amount(), visibility: metadata.noteType() === NoteType.Private ? 'private' : 'public',
      }];
    }));
  });
}
