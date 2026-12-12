import { AccountId, NoteScript, NoteType, type Account, type MidenClient, type VaultAsset } from '@miden-sdk/miden-sdk';
import { noteAssetCount, withNoteHandles } from './note-file.ts';
import type { FungibleNoteToClaim } from './session-types.ts';
import type { AccountAsset } from './types.ts';
export type { AccountAsset } from './types.ts';

export function describeAsset(asset: VaultAsset): AccountAsset {
  return withNoteHandles<AccountAsset>(own => {
    const issuerId = own(asset.faucetId()).toString();
    if (asset.kind() === 'fungible') return { kind: 'fungible', issuerId, amount: own(asset.asFungible()).amount() };
    return { kind: 'nonFungible', issuerId, vaultKey: own(asset.vaultKey()).toHex(), value: own(asset.intoWord()).toHex() };
  });
}

export function readBalance(account: Account, faucetId: string): bigint {
  return withNoteHandles(own => own(account.vault()).getBalance(own(AccountId.fromHex(faucetId))));
}

/** Project a synced vault to plain data before the next asynchronous read. */
export function readVault(account: Account, tokenId: string) {
  return withNoteHandles(own => {
    const vault = own(account.vault());
    const assets = vault.assets().map(own).map(describeAsset);
    return { assets, nonce: own(account.nonce()).asInt(), balance: vault.getBalance(own(AccountId.fromHex(tokenId))) };
  });
}

/** The inbox is for the recipient. A P2IDE sender can also have a consumable note after the recovery block. */
export async function listFungibleNotes(client: MidenClient, accountId: string): Promise<FungibleNoteToClaim[]> {
  const records = await client.notes.listAvailable({ account: accountId });
  return withNoteHandles(own => {
    records.forEach(own);
    const p2id = own(own(NoteScript.p2id()).root()).toHex();
    const p2ide = own(own(NoteScript.p2ide()).root()).toHex();
    const account = own(AccountId.fromHex(accountId));
    const suffix = own(account.suffix()).asInt(), prefix = own(account.prefix()).asInt();
    return records.flatMap(record => withNoteHandles<FungibleNoteToClaim[]>(keep => {
      const id = record.id();
      if (!id) return [];
      keep(id);
      const metadata = record.metadata();
      if (!metadata) return [];
      keep(metadata);
      const details = keep(record.details());
      const recipient = keep(details.recipient());
      const root = keep(keep(recipient.script()).root()).toHex();
      if (root !== p2id && root !== p2ide) return [];
      const target = root === p2ide ? 2 : 0;
      const storage = keep(recipient.storage()).items().map(keep);
      if (storage[target]?.asInt() !== suffix || storage[target + 1]?.asInt() !== prefix) return [];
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
