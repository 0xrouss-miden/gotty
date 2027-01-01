import type { Account, MidenClient } from '@miden-sdk/miden-sdk';
import type { Multisig } from '@openzeppelin/miden-multisig-client';
import type { MidenNetworkName } from '../network.ts';
import { accountId } from '../address.ts';
import { canonicalFungibles } from '../notes/private.ts';
import { buildPrivateSendProposal, copyPrivateSendFile, restorePrivateSendProposal } from './private-proposal.ts';
import type { FungibleAmount } from '../account/types.ts';
import type { PrivateFungibleNoteFile } from '../notes/types.ts';

export { canonicalFungibles as normalizeFungibleSendAssets } from '../notes/private.ts';

export function copyPrivateFungibleSendFile(file: PrivateFungibleNoteFile, expectedBoundBlock?: number, network?: MidenNetworkName): PrivateFungibleNoteFile {
  return copyPrivateSendFile(file, { assets: canonicalFungibles(file.assets, network) }, expectedBoundBlock, network);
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
