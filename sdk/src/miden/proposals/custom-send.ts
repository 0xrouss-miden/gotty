import type { Account, TransactionSummary } from '@miden-sdk/miden-sdk';
import { AccountInspector, type Multisig, type Proposal } from '@openzeppelin/miden-multisig-client';
import { PilotError } from '../errors.ts';
import type { ReviewedProposal } from './local.ts';
import { withNativeHandles } from '../native-handles.ts';

export function checkCustomSendPolicy(account: Multisig, local: Account) {
  const policy = AccountInspector.fromAccount(local);
  const signer = account.signers[0];
  // Guardian's generic custom handler uses the default threshold. The VM also checks the two
  // wallet procedures that create a payment note. This SDK currently opens single-EVM-owner accounts.
  if (policy.numSigners !== 1 || policy.threshold !== 1 || policy.signers.length !== 1 || account.signers.length !== 1 ||
      signer.scheme !== 'ecdsa' || policy.signers[0].scheme !== signer.scheme || policy.signers[0].commitment !== signer.commitment ||
      !policy.guardianCommitment || policy.guardianCommitment !== account.guardianCommitment ||
      !policy.guardianScheme || policy.guardianScheme !== account.guardianScheme ||
      (policy.procedureThresholds.get('create_note') ?? 1) !== 1 || (policy.procedureThresholds.get('send_asset') ?? 1) !== 1 ||
      account.getEffectiveThreshold('custom') !== 1 || account.getEffectiveThreshold('p2id') !== 1) {
    throw new PilotError('This payment requires one EVM approver and Guardian for note creation and asset transfers.');
  }
}

export function customSendDraft(local: Account, nonce: number, summary: TransactionSummary, boundBlock: number,
  label: 'swap_offer' | 'private_fungible_send' | 'private_non_fungible_send'): ReviewedProposal {
  return withNativeHandles(own => {
    const common = { description: '', requiredSignatures: 1, boundBlockNum: boundBlock };
    const proposal: Proposal = { id: own(summary.toCommitment()).toHex(), accountId: own(local.id()).toString(), nonce,
      txSummary: btoa(Array.from(summary.serialize(), byte => String.fromCharCode(byte)).join('')),
      metadata: { ...common, proposalType: 'custom', rawProposalType: label }, status: 'pending', signatures: [],
      verification: { status: 'unchecked' } };
    return { proposal, baseCommitment: own(local.to_commitment()).toHex(), metadata: { ...common, proposalType: label }, published: false };
  });
}
