import {
  AccountId, Felt, FeltArray, FungibleAsset, MidenArrays, Note, NoteAssets, NoteDetails, NoteFile,
  NoteMetadata, NoteRecipient, NoteScript, NoteStorage, NoteTag, NoteType, TransactionSummary, Word,
  type Account, type AssetVault, type MidenClient,
} from '@miden-sdk/miden-sdk';
import {
  executeForSummaryAtTip, summaryApprovalExpirationBlockNum, summaryBoundBlockNum, summarySalt, type Multisig,
} from '@openzeppelin/miden-multisig-client';
import { accountId } from '../address.ts';
import { checkCustomSendPolicy, customSendDraft } from '../proposals/custom-send.ts';
import { InsufficientBalanceError, PilotError } from '../errors.ts';
import { matchesSerializedBytes, nativeHandleScope, withNativeHandles, type OwnNativeHandle } from '../native-handles.ts';
import { verifyPaymentAccount } from '../transactions/account-effects.ts';
import { checkPrivateClaimFileSize, expectedPrivatePaymentNote, inspectPrivateFungibleClaim, inspectPrivateNonFungibleClaim } from '../notes/private.ts';
import { verifyPrivateFungibleOutput, verifyPrivateNonFungibleOutput } from '../transactions/private-output.ts';
import { reportMissingFee } from '../transactions/missing-fee.ts';
import { randomNoteWord } from '../notes/serial.ts';
import type { PrivateFungibleNoteFile, PrivateNonFungibleNoteFile } from '../notes/types.ts';

type FileDescriptor = Omit<PrivateFungibleNoteFile, 'assets'>;
type Terms = Pick<PrivateFungibleNoteFile, 'assets'> | Pick<PrivateNonFungibleNoteFile, 'asset'>;

function mismatch(): never {
  throw new PilotError('The private payment backup and signed proposal must match.');
}

function privateNote(maker: AccountId, target: AccountId, assets: NoteAssets, serial: Word, own: OwnNativeHandle) {
  // Standard P2ID storage uses suffix, prefix and two reserved zero elements.
  const storage = own(new NoteStorage(new FeltArray([target.suffix(), target.prefix(), new Felt(0n), new Felt(0n)])));
  const recipient = own(new NoteRecipient(serial, own(NoteScript.p2id()), storage));
  return own(new Note(assets, own(new NoteMetadata(maker, NoteType.Private, own(NoteTag.withAccountTarget(target)))), recipient));
}

function expectedFile(note: Note, boundBlock: number, own: OwnNativeHandle) {
  const details = own(new NoteDetails(own(note.assets()), own(note.recipient())));
  return own(NoteFile.fromExpectedNote(details, own(own(note.metadata()).tag()), boundBlock));
}

/** Snapshot caller-owned bytes and verify the actual contents before disclosing anything about the payment. */
export function copyPrivateSendFile<T extends Terms>(file: FileDescriptor, terms: T, expectedBoundBlock?: number) {
  const { bytes: original, senderId, recipientId, proposalId, noteId } = file;
  checkPrivateClaimFileSize(original);
  const isId = (value: unknown) => typeof value === 'string' && value.length === 66 && /^0x[0-9a-f]{64}$/.test(value);
  if (!isId(proposalId) || !isId(noteId) ||
      'amount' in file || 'faucetId' in file || ('assets' in terms ? 'asset' in file : 'assets' in file)) mismatch();
  const bytes = Uint8Array.from(original);
  const target = accountId(recipientId), sender = accountId(senderId);
  const noteTerms = 'assets' in terms
    ? inspectPrivateFungibleClaim(bytes, noteId, target, terms.assets, 'original')
    : inspectPrivateNonFungibleClaim(bytes, noteId, target, terms.asset);
  if (noteTerms.senderId !== undefined) mismatch();
  withNativeHandles(own => {
    const saved = own(NoteFile.deserialize(bytes));
    const details = saved.noteDetails();
    if (!details) mismatch();
    own(details);
    const serial = own(own(details.recipient()).serialNum());
    const note = privateNote(own(AccountId.fromHex(sender)), own(AccountId.fromHex(target)), own(details.assets()), serial, own);
    const bound = saved.afterBlockNum();
    if (bound === undefined || (expectedBoundBlock !== undefined && bound !== expectedBoundBlock) || own(note.id()).toString() !== noteId ||
        !matchesSerializedBytes(expectedFile(note, bound, own), bytes)) mismatch();
  });
  return Object.freeze<FileDescriptor & T>({ ...terms, bytes, proposalId, noteId, senderId: sender, recipientId: target });
}

type Recipe = { serial: BigUint64Array; boundBlock: number; salt: BigUint64Array };

function fundedNoteAssets(vault: AssetVault, terms: Terms, own: OwnNativeHandle) {
  if ('assets' in terms) {
    const assets = terms.assets.map(({ faucetId, amount }) => {
      const issuer = own(AccountId.fromHex(faucetId));
      if (vault.getBalance(issuer) < amount) throw new InsufficientBalanceError('asset', 'Insufficient funds for the private payment.');
      return own(new FungibleAsset(issuer, amount));
    });
    return own(new NoteAssets(assets));
  }
  const { issuerId, vaultKey, value } = terms.asset;
  const held = vault.nonFungibleAssets().map(own).find(asset => own(asset.vaultKey()).toHex() === vaultKey);
  if (!held || own(held.faucetId()).toString() !== issuerId || own(held.intoWord()).toHex() !== value) {
    throw new PilotError('The sender’s vault does not hold this exact non-fungible asset.');
  }
  return own(new NoteAssets([held]));
}

function verifyOutput(summary: TransactionSummary, note: Note, senderId: string, terms: Terms, feeFaucetId: string) {
  return 'assets' in terms ? verifyPrivateFungibleOutput(summary, note, senderId, terms.assets, feeFaucetId)
    : verifyPrivateNonFungibleOutput(summary, note, senderId, terms.asset, feeFaucetId);
}

export async function buildPrivateSendProposal<T extends Terms>(client: MidenClient, account: Multisig, local: Account, nonce: number,
  recipientId: string, terms: T, feeFaucetId: string, recipe?: Recipe) {
  const scope = nativeHandleScope(), { own } = scope;
  try {
    const maker = own(local.id()), senderId = maker.toString();
    if (senderId !== account.accountId || !Number.isSafeInteger(nonce) || BigInt(nonce) !== own(local.nonce()).asInt() + 1n) {
      throw new PilotError('The payment must use the current sender account and its next nonce.');
    }
    checkCustomSendPolicy(account, local);
    const vault = own(local.vault());
    const assets = fundedNoteAssets(vault, terms, own);
    const native = own(await client.feeFaucetId());
    if (native.toString() !== feeFaucetId) throw new PilotError('The payment fee asset differs from the native fee faucet.');
    const tip = Number(await client.getSyncHeight()), boundBlock = recipe?.boundBlock ?? tip;
    if (!Number.isSafeInteger(boundBlock) || boundBlock < 0 || tip < boundBlock || tip >= boundBlock + 32) {
      throw new PilotError('The private payment is outside its approval window.');
    }
    const note = privateNote(maker, own(AccountId.fromHex(recipientId)), assets, own(new Word(recipe?.serial ?? randomNoteWord())), own);
    const builder = own(await client.feeAwareTransactionRequestBuilder(maker, {
      feeConversionSalt: new Word(recipe?.salt ?? randomNoteWord()), boundBlockNum: boundBlock, approvalExpirationDelta: 32,
    }));
    const outputs = new MidenArrays.NoteArray();
    outputs.push(note);
    const request = own(own(builder.withOwnOutputNotes(outputs)).build());
    const summary = own(await reportMissingFee(executeForSummaryAtTip(client, senderId, request)));
    const expiresAt = summaryApprovalExpirationBlockNum(summary);
    if (summaryBoundBlockNum(summary) !== boundBlock || expiresAt !== boundBlock + 32) throw new PilotError('Unexpected payment approval window.');
    verifyPaymentAccount(summary, local, 'send');
    const fee = verifyOutput(summary, note, senderId, terms, feeFaucetId);
    const nativeAmount = 'assets' in terms ? terms.assets.find(asset => asset.faucetId === feeFaucetId)?.amount ?? 0n : 0n;
    if (vault.getBalance(native) < nativeAmount + fee) throw new InsufficientBalanceError('fee', 'Insufficient native funds for the payment and its fee.');
    const draft = customSendDraft(local, nonce, summary, boundBlock, 'assets' in terms ? 'private_fungible_send' : 'private_non_fungible_send');
    const file = Object.freeze<FileDescriptor & T>({ ...terms, proposalId: draft.proposal.id, noteId: own(note.id()).toString(), senderId, recipientId,
      bytes: Uint8Array.from(expectedFile(note, boundBlock, own).serialize()) });
    return { draft, requestBytes: Uint8Array.from(request.serialize()), file, fee, boundBlock, expiresAt };
  } finally { scope.close(); }
}

export async function restorePrivateSendProposal<T extends Terms>(client: MidenClient, account: Multisig, local: Account, nonce: number,
  file: FileDescriptor, terms: T, txSummaryBase64: string, feeFaucetId: string) {
  if (file.senderId !== account.accountId) mismatch();
  const recipe = withNativeHandles(own => {
    const summary = own(TransactionSummary.deserialize(Uint8Array.from(atob(txSummaryBase64), char => char.charCodeAt(0))));
    const boundBlock = summaryBoundBlockNum(summary);
    if (own(summary.toCommitment()).toHex() !== file.proposalId || summaryApprovalExpirationBlockNum(summary) !== boundBlock + 32) mismatch();
    const saved = own(NoteFile.deserialize(file.bytes)), details = saved.noteDetails();
    if (!details || saved.afterBlockNum() !== boundBlock) mismatch();
    const note = expectedPrivatePaymentNote(own(details), file.recipientId, file.senderId, own);
    verifyPaymentAccount(summary, local, 'send');
    verifyOutput(summary, note, file.senderId, terms, feeFaucetId);
    const serial = own(own(details.recipient()).serialNum()).toU64s();
    return { serial, boundBlock, salt: own(summarySalt(summary)).toU64s() };
  });
  const result = await buildPrivateSendProposal(client, account, local, nonce, file.recipientId, terms, feeFaucetId, recipe);
  if (result.draft.proposal.txSummary !== txSummaryBase64 || result.file.noteId !== file.noteId ||
      result.file.bytes.length !== file.bytes.length || !file.bytes.every((byte, index) => byte === result.file.bytes[index])) mismatch();
  return result;
}
