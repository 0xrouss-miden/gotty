import {
  AccountId, NoteScript, NoteType, type Account, type MidenClient, type NoteRecipient, type VaultAsset,
} from '@miden-sdk/miden-sdk';
import { noteAssetCount, withNativeHandles, type OwnNativeHandle } from '../native-handles.ts';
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

/** The payments this SDK can recognize. Another Miden version can have other scripts. */
export function payeeScripts(): [p2id: string, p2ide: string] {
  return withNativeHandles(own => [own(own(NoteScript.p2id()).root()).toHex(), own(own(NoteScript.p2ide()).root()).toHex()]);
}

/** P2ID and P2IDE notes keep the account that can claim them in storage. */
export function payeeMatcher(accountId: string, own: OwnNativeHandle) {
  const [p2id, p2ide] = payeeScripts();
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
