import { NonFungibleAsset as MidenNonFungibleAsset, Word, type Account, type MidenClient } from '@miden-sdk/miden-sdk';
import type { Multisig } from '@openzeppelin/miden-multisig-client';
import type { MidenNetworkName } from '../network.ts';
import { accountId, assetId, isMidenDecodeError } from '../address.ts';
import { withNativeHandles } from '../native-handles.ts';
import { InvalidPrivatePaymentInput } from '../notes/private.ts';
import { buildPrivateSendProposal, copyPrivateSendFile, restorePrivateSendProposal } from './private-proposal.ts';
import type { NonFungibleAsset } from '../account/types.ts';
import type { PrivateNonFungibleNoteFile } from '../notes/types.ts';

/** Decode both words locally and snapshot the issuer and complete asset before requesting disclosure. */
export function normalizeNonFungibleSendAsset(input: NonFungibleAsset, network?: MidenNetworkName): NonFungibleAsset {
  const { issuerId: suppliedIssuer, vaultKey, value } = input ?? {};
  const isWord = (word: unknown): word is string => typeof word === 'string' && word.length === 66 && /^0x[0-9a-f]{64}$/i.test(word);
  if (!isWord(vaultKey) || !isWord(value)) {
    throw new InvalidPrivatePaymentInput('Supply the non-fungible asset’s complete vault key and value as 32-byte hex words.');
  }
  const issuerId = assetId(suppliedIssuer, network);
  return withNativeHandles(own => {
    let asset: MidenNonFungibleAsset;
    try {
      asset = own(MidenNonFungibleAsset.fromVaultEntry(own(Word.fromHex(vaultKey.toLowerCase())), own(Word.fromHex(value.toLowerCase()))));
    } catch (error) {
      if (!isMidenDecodeError(error, 'Error instantiating Word from hex', 'Failed to create NonFungibleAsset')) throw error;
      throw new InvalidPrivatePaymentInput('The vault key and value must describe a standard non-fungible asset.');
    }
    const issuer = own(asset.faucetId());
    const key = own(asset.vaultKey()).toHex(), canonicalValue = own(asset.intoWord()).toHex();
    if (issuer.toString() !== issuerId || key !== vaultKey.toLowerCase() || canonicalValue !== value.toLowerCase()) {
      throw new InvalidPrivatePaymentInput('The non-fungible asset differs from the supplied issuer, vault key or value.');
    }
    // AccountId v1 commits to its issuer callback flag in bit 5 of the prefix.
    if ((own(issuer.prefix()).asInt() & (1n << 5n)) !== 0n) {
      throw new InvalidPrivatePaymentInput('This asset requires an issuer transfer callback. Choose a standard asset without callbacks.');
    }
    return Object.freeze({ issuerId, vaultKey: key, value: canonicalValue });
  });
}

export function copyPrivateNonFungibleSendFile(file: PrivateNonFungibleNoteFile, expectedBoundBlock?: number, network?: MidenNetworkName): PrivateNonFungibleNoteFile {
  return copyPrivateSendFile(file, { asset: normalizeNonFungibleSendAsset(file.asset, network) }, expectedBoundBlock, network);
}

export function buildPrivateNonFungibleSendProposal(client: MidenClient, account: Multisig, local: Account, nonce: number,
  recipientId: string, asset: NonFungibleAsset, feeFaucetId: string) {
  return buildPrivateSendProposal(client, account, local, nonce, accountId(recipientId), { asset: normalizeNonFungibleSendAsset(asset) }, feeFaucetId);
}

export async function restorePrivateNonFungibleSendProposal(client: MidenClient, account: Multisig, local: Account, nextNonce: number,
  original: PrivateNonFungibleNoteFile, txSummaryBase64: string, feeFaucetId: string) {
  const file = copyPrivateNonFungibleSendFile(original);
  return restorePrivateSendProposal(client, account, local, nextNonce, file, { asset: file.asset }, txSummaryBase64, feeFaucetId);
}
