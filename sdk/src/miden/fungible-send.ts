import type { Account, MidenClient } from '@miden-sdk/miden-sdk';
import type { Multisig } from '@openzeppelin/miden-multisig-client';
import { accountId } from './address.ts';
import { canonicalFungibles } from './private-notes.ts';
import { buildPrivateSendProposal, copyPrivateSendFile, restorePrivateSendProposal } from './private-send-proposal.ts';
import type { FungibleAmount, PrivateFungibleNoteFile } from './types.ts';

export { canonicalFungibles as normalizeFungibleSendAssets } from './private-notes.ts';

export function copyPrivateFungibleSendFile(file: PrivateFungibleNoteFile, expectedBoundBlock?: number): PrivateFungibleNoteFile {
  return copyPrivateSendFile(file, { assets: canonicalFungibles(file.assets) }, expectedBoundBlock);
}

export function buildPrivateFungibleSendProposal(client: MidenClient, account: Multisig, local: Account, nonce: number,
  recipientId: string, assets: readonly FungibleAmount[], feeFaucetId: string) {
  return buildPrivateSendProposal(client, account, local, nonce, accountId(recipientId), { assets: canonicalFungibles(assets) }, feeFaucetId);
}

export async function restorePrivateFungibleSendProposal(client: MidenClient, account: Multisig, local: Account, nonce: number,
  original: PrivateFungibleNoteFile, txSummaryBase64: string, feeFaucetId: string) {
  const file = copyPrivateFungibleSendFile(original);
  return restorePrivateSendProposal(client, account, local, nonce, file, { assets: file.assets }, txSummaryBase64, feeFaucetId);
}
