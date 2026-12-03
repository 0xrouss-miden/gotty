import {
  AccountId, Felt, FeltArray, FungibleAsset, MidenArrays, Note, NoteAssets, NoteDetails, NoteFile,
  NoteMetadata, NoteRecipient, NoteScript, NoteStorage, NoteTag, NoteType, TransactionSummary, Word,
  type Account, type MidenClient,
} from '@miden-sdk/miden-sdk';
import {
  executeForSummaryAtTip, summaryApprovalExpirationBlockNum, summaryBoundBlockNum, summarySalt, type Multisig,
} from '@openzeppelin/miden-multisig-client';
import { accountId } from './address.ts';
import { checkCustomSendPolicy, customSendDraft } from './custom-send.ts';
import { PilotError } from './errors.ts';
import { matchesNoteFileEncoding, noteHandleScope, withNoteHandles, type OwnNoteHandle } from './note-file.ts';
import { verifyPaymentAccount } from './payment-account.ts';
import { canonicalFungibles, checkPrivateClaimFileSize, inspectPrivateFungibleClaim } from './private-notes.ts';
import { verifyPrivateFungibleOutput } from './private-send.ts';
import { randomNoteWord } from './swap.ts';
import type { FungibleAmount, PrivateFungibleNoteFile } from './types.ts';

export { canonicalFungibles as normalizeFungibleSendAssets } from './private-notes.ts';

function mismatch(): never {
  throw new PilotError('The private payment backup and signed proposal must match.');
}

function privateNote(maker: AccountId, target: AccountId, assets: readonly FungibleAmount[], serial: BigUint64Array, own: OwnNoteHandle) {
  // Standard P2ID storage uses suffix, prefix and two reserved zero elements.
  const storage = own(new NoteStorage(new FeltArray([target.suffix(), target.prefix(), new Felt(0n), new Felt(0n)])));
  const recipient = own(new NoteRecipient(own(new Word(serial)), own(NoteScript.p2id()), storage));
  const values = assets.map(({ faucetId, amount }) => own(new FungibleAsset(own(AccountId.fromHex(faucetId)), amount)));
  return own(new Note(own(new NoteAssets(values)), own(new NoteMetadata(maker, NoteType.Private, own(NoteTag.withAccountTarget(target)))), recipient));
}

function expectedFile(note: Note, boundBlock: number, own: OwnNoteHandle) {
  const details = own(new NoteDetails(own(note.assets()), own(note.recipient())));
  return own(NoteFile.fromExpectedNote(details, own(own(note.metadata()).tag()), boundBlock));
}

/** Snapshot caller-owned bytes and verify the actual contents before disclosing anything about the payment. */
export function copyPrivateFungibleSendFile(file: PrivateFungibleNoteFile, expectedBoundBlock?: number): PrivateFungibleNoteFile {
  const { bytes: original, assets: input, senderId, recipientId, proposalId, noteId } = file;
  checkPrivateClaimFileSize(original);
  if (!/^0x[0-9a-f]{64}$/.test(proposalId) || !/^0x[0-9a-f]{64}$/.test(noteId)) mismatch();
  const bytes = Uint8Array.from(original), assets = canonicalFungibles(input);
  const target = accountId(recipientId), sender = accountId(senderId);
  const terms = inspectPrivateFungibleClaim(bytes, noteId, target, assets);
  if (terms.senderId !== undefined || !assets.every((asset, index) => asset.faucetId === terms.assets[index].faucetId)) mismatch();
  withNoteHandles(own => {
    const saved = own(NoteFile.deserialize(bytes));
    const details = saved.noteDetails();
    if (!details) mismatch();
    own(details);
    const tag = own(NoteTag.withAccountTarget(own(AccountId.fromHex(target))));
    const metadata = own(new NoteMetadata(own(AccountId.fromHex(sender)), NoteType.Private, tag));
    const note = own(new Note(own(details.assets()), metadata, own(details.recipient())));
    const bound = saved.afterBlockNum();
    if (bound === undefined || (expectedBoundBlock !== undefined && bound !== expectedBoundBlock) || own(note.id()).toString() !== noteId ||
        !matchesNoteFileEncoding(expectedFile(note, bound, own), bytes)) mismatch();
  });
  return Object.freeze({ bytes, assets, proposalId, noteId, senderId: sender, recipientId: target });
}

type Recipe = { serial: BigUint64Array; boundBlock: number; salt: BigUint64Array };

export function buildPrivateFungibleSendProposal(client: MidenClient, account: Multisig, local: Account, nonce: number,
  recipientId: string, assets: readonly FungibleAmount[], feeFaucetId: string) {
  return buildPayment(client, account, local, nonce, accountId(recipientId), canonicalFungibles(assets), feeFaucetId);
}

async function buildPayment(client: MidenClient, account: Multisig, local: Account, nonce: number,
  recipientId: string, assets: readonly FungibleAmount[], feeFaucetId: string, recipe?: Recipe) {
  const scope = noteHandleScope(), { own } = scope;
  try {
    const maker = own(local.id()), senderId = maker.toString();
    if (senderId !== account.accountId || !Number.isSafeInteger(nonce) || BigInt(nonce) !== own(local.nonce()).asInt() + 1n) {
      throw new PilotError('The payment must use the current sender account and its next nonce.');
    }
    checkCustomSendPolicy(account, local);
    const vault = own(local.vault());
    for (const asset of assets) {
      if (vault.getBalance(own(AccountId.fromHex(asset.faucetId))) < asset.amount) throw new PilotError('Insufficient funds for the private payment.');
    }
    const native = own(await client.feeFaucetId());
    if (native.toString() !== feeFaucetId) throw new PilotError('The payment fee asset differs from the native fee faucet.');
    const tip = Number(await client.getSyncHeight()), boundBlock = recipe?.boundBlock ?? tip;
    if (!Number.isSafeInteger(boundBlock) || boundBlock < 0 || tip < boundBlock || tip >= boundBlock + 32) {
      throw new PilotError('The private payment is outside its approval window.');
    }
    const note = privateNote(maker, own(AccountId.fromHex(recipientId)), assets, recipe?.serial ?? randomNoteWord(), own);
    const outputs = new MidenArrays.NoteArray();
    outputs.push(note);
    const builder = own(await client.feeAwareTransactionRequestBuilder(maker, {
      feeConversionSalt: new Word(recipe?.salt ?? randomNoteWord()), boundBlockNum: boundBlock, approvalExpirationDelta: 32,
    }));
    const request = own(own(builder.withOwnOutputNotes(outputs)).build());
    const summary = own(await executeForSummaryAtTip(client, senderId, request));
    const expiresAt = summaryApprovalExpirationBlockNum(summary);
    if (summaryBoundBlockNum(summary) !== boundBlock || expiresAt !== boundBlock + 32) throw new PilotError('Unexpected payment approval window.');
    verifyPaymentAccount(summary, local, 'send');
    const fee = verifyPrivateFungibleOutput(summary, note, senderId, assets, feeFaucetId);
    const nativeAmount = assets.find(asset => asset.faucetId === feeFaucetId)?.amount ?? 0n;
    if (vault.getBalance(native) < nativeAmount + fee) throw new PilotError('Insufficient native funds for the payment and its fee.');
    const draft = customSendDraft(local, nonce, summary, boundBlock, 'private_fungible_send');
    const file = Object.freeze({ proposalId: draft.proposal.id, noteId: own(note.id()).toString(), senderId, recipientId, assets,
      bytes: Uint8Array.from(expectedFile(note, boundBlock, own).serialize()) });
    return { draft, requestBytes: Uint8Array.from(request.serialize()), file, fee, boundBlock, expiresAt };
  } finally { scope.close(); }
}

export async function restorePrivateFungibleSendProposal(client: MidenClient, account: Multisig, local: Account, nonce: number,
  original: PrivateFungibleNoteFile, txSummaryBase64: string, feeFaucetId: string) {
  const file = copyPrivateFungibleSendFile(original);
  if (file.senderId !== account.accountId) mismatch();
  const recipe = withNoteHandles(own => {
    const summary = own(TransactionSummary.deserialize(Uint8Array.from(atob(txSummaryBase64), char => char.charCodeAt(0))));
    const boundBlock = summaryBoundBlockNum(summary);
    if (own(summary.toCommitment()).toHex() !== file.proposalId || summaryApprovalExpirationBlockNum(summary) !== boundBlock + 32) mismatch();
    const saved = own(NoteFile.deserialize(file.bytes)), details = saved.noteDetails();
    if (!details || saved.afterBlockNum() !== boundBlock) mismatch();
    const serial = own(own(own(details).recipient()).serialNum()).toU64s();
    const note = privateNote(own(AccountId.fromHex(file.senderId)), own(AccountId.fromHex(file.recipientId)), file.assets, serial, own);
    verifyPaymentAccount(summary, local, 'send');
    verifyPrivateFungibleOutput(summary, note, file.senderId, file.assets, feeFaucetId);
    return { serial, boundBlock, salt: own(summarySalt(summary)).toU64s() };
  });
  const result = await buildPayment(client, account, local, nonce, file.recipientId, file.assets, feeFaucetId, recipe);
  if (result.draft.proposal.txSummary !== txSummaryBase64 || result.file.noteId !== file.noteId ||
      result.file.bytes.length !== file.bytes.length || !file.bytes.every((byte, index) => byte === result.file.bytes[index])) mismatch();
  return result;
}
