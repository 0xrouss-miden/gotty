import { StoragePatchOperation, type Account, type TransactionSummary } from '@miden-sdk/miden-sdk';
import { AccountInspector, summaryApprovalExpirationBlockNum } from '@openzeppelin/miden-multisig-client';
import { PilotError } from '../errors.ts';
import { withNativeHandles } from '../native-handles.ts';
import { isBlock } from '../operation-recovery/handle.ts';
import { matchesCode } from '../transactions/account-effects.ts';
import { signedSummaryAnchor } from '../transactions/id.ts';
import { reviewFungibleEffects } from '../transactions/vault-effects.ts';

const guardianSlot = 'miden::standards::auth::guardian::pub_key';
const zero = '0x' + '0'.repeat(64);

export function requirePolicy(account: Account, accountId: string, guardian: string, nonce: number) {
  const valid = withNativeHandles(own => account.isPrivate() && !account.isNew() && own(account.id()).toString() === accountId &&
    Number.isSafeInteger(nonce) && nonce > 0 && own(account.nonce()).asInt() === BigInt(nonce));
  if (!valid) throw new PilotError('A Guardian change requires the original deployed private account.');
  const policy = AccountInspector.fromAccount(account);
  const [owner] = policy.signers;
  if (policy.guardianScheme !== 'ecdsa' || policy.guardianCommitment !== guardian || policy.threshold !== 1 ||
      policy.numSigners !== 1 || policy.signers.length !== 1 || owner.scheme !== 'ecdsa') {
    throw new PilotError('The account policy does not match the Guardian change.');
  }
  return owner.commitment.toLowerCase();
}

/** The signed summary permits exactly one slot update and the native fee, with no user inputs or outputs. */
export function checkSummary(summary: TransactionSummary, accountId: string, target: string, feeFaucetId: string) {
  return withNativeHandles(own => {
    const delta = own(summary.accountDelta());
    const storage = own(delta.storage());
    const slots = storage.mapSlots().map(own);
    const entries = slots[0]?.entries().map(own);
    const anchor = signedSummaryAnchor(summary);
    const approvalExpiresAt = summaryApprovalExpirationBlockNum(summary);
    if (own(delta.id()).toString() !== accountId || own(delta.nonceDelta()).asInt() !== 1n ||
        storage.valueSlots().map(own).length || slots.length !== 1 || slots[0].slotName !== guardianSlot ||
        slots[0].operation !== StoragePatchOperation.Update || entries.length !== 1 ||
        own(entries[0].key).toHex() !== zero || own(entries[0].value).toHex() !== target ||
        !matchesCode(delta, storage.serialize().length, own(delta.vault()).serialize().length, undefined, own) ||
        !isBlock(approvalExpiresAt) || approvalExpiresAt !== anchor.block + 32) {
      throw new PilotError('The proposed change differs from the selected Guardian or expiry.');
    }
    const fee = reviewFungibleEffects(summary, { accountId, feeFaucetId, changes: [] });
    return { proposalId: own(summary.toCommitment()).toHex(), anchor, approvalExpiresAt, fee };
  });
}
