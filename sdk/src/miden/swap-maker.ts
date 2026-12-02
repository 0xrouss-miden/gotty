import {
  AccountId, buildSwapTag, Felt, FeltArray, FungibleAsset, MidenArrays, Note, NoteAssets, NoteDetails,
  NoteDetailsAndTag, NoteFile, NoteMetadata, NoteRecipient, NoteScript, NoteStorage, NoteTag, NoteType,
  TransactionSummary, Word, type Account, type MidenClient,
} from '@miden-sdk/miden-sdk';
import {
  AccountInspector, executeForSummaryAtTip, summaryApprovalExpirationBlockNum, summaryBoundBlockNum, summarySalt,
  type Multisig, type Proposal,
} from '@openzeppelin/miden-multisig-client';
import { validateAmount } from './amount.ts';
import { PilotError } from './errors.ts';
import type { ReviewedProposal } from './local-proposal.ts';
import { verifyPaymentAccount } from './payment-account.ts';
import { reviewFungibleEffects } from './payment.ts';
import { randomSwapWord, readTerms, swapPaybackRecipient } from './swap.ts';
import type { SwapAsset, SwapOfferFiles } from './types.ts';

function checkMakerPolicy(account: Multisig, local: Account) {
  const policy = AccountInspector.fromAccount(local);
  // Guardian's generic custom handler uses the default threshold. The VM also checks the two
  // wallet procedures that create the offer. This SDK currently opens single-EVM-owner accounts.
  if (policy.numSigners !== 1 || policy.threshold !== 1 || policy.signers.length !== 1 ||
      policy.signers[0].scheme !== 'ecdsa' || policy.signers[0].commitment !== account.signers[0]?.commitment ||
      !policy.guardianCommitment || policy.guardianCommitment !== account.guardianCommitment ||
      !policy.guardianScheme || policy.guardianScheme !== account.guardianScheme ||
      (policy.procedureThresholds.get('create_note') ?? 1) !== 1 || (policy.procedureThresholds.get('send_asset') ?? 1) !== 1 ||
      account.getEffectiveThreshold('custom') !== 1 || account.getEffectiveThreshold('p2id') !== 1) {
    throw new PilotError('This swap requires one EVM approver and Guardian for note creation and asset transfers.');
  }
}

type OfferRecipe = { serial: BigUint64Array; boundBlock: number; salt: BigUint64Array };

/** Bind a reopened offer to the canonical transfer which funded it, including its protocol fee. */
export function isSwapCreation(summary: TransactionSummary, accountId: string, noteId: string, feeFaucetId: string): boolean {
  const outputs = summary.outputNotes();
  const notes = outputs.notes();
  try {
    for (const output of notes) {
      const id = output.id();
      try { if (id.toString() !== noteId) continue; } finally { id.free?.(); }
      const note = output.intoFull();
      if (!note) return false;
      const metadata = note.metadata();
      const sender = metadata.sender();
      try {
        if (metadata.noteType() !== NoteType.Private || sender.toString() !== accountId) return false;
        const { receive: offered } = readTerms(note);
        reviewFungibleEffects(summary, { accountId, feeFaucetId, outputId: noteId, changes: [[offered.faucetId, -offered.amount]] });
        return true;
      } catch (error) {
        if (error instanceof PilotError) return false;
        throw error;
      } finally { sender.free?.(); metadata.free?.(); note.free?.(); }
    }
    return false;
  } finally { for (const note of notes) note.free?.(); outputs.free?.(); }
}

/** Constructs the standard Miden SWAP and its future private P2ID, entirely on the maker's device. */
export function buildSwapOfferProposal(client: MidenClient, account: Multisig, local: Account, nonce: number,
  offer: SwapAsset, request: SwapAsset, feeFaucetId: string) {
  return buildOffer(client, account, local, nonce, offer, request, feeFaucetId);
}

async function buildOffer(client: MidenClient, account: Multisig, local: Account, nonce: number,
  offered: SwapAsset, requested: SwapAsset, feeFaucetId: string, recipe?: OfferRecipe) {
  const handles: { free(): void }[] = [];
  function own<T extends { free(): void }>(handle: T): T { handles.push(handle); return handle; }
  try {
    const maker = own(local.id());
    const makerId = maker.toString();
    if (makerId !== account.accountId || !Number.isSafeInteger(nonce) || BigInt(nonce) !== own(local.nonce()).asInt() + 1n) {
      throw new PilotError('The swap must use the current maker account and its next nonce.');
    }
    checkMakerPolicy(account, local);
    const offerId = own(AccountId.fromHex(offered.faucetId)), wantId = own(AccountId.fromHex(requested.faucetId));
    const offer = Object.freeze({ faucetId: offerId.toString(), amount: validateAmount(offered.amount) });
    const request = Object.freeze({ faucetId: wantId.toString(), amount: validateAmount(requested.amount) });
    if (offer.faucetId === request.faucetId) throw new PilotError('Choose a swap between two different token issuers.');
    const native = own(await client.feeFaucetId());
    if (native.toString() !== feeFaucetId) throw new PilotError('The swap fee asset differs from the native fee faucet.');
    const vault = own(local.vault());
    if (vault.getBalance(offerId) < offer.amount) throw new PilotError('Insufficient balance for the offered swap asset.');

    const serial = recipe?.serial ?? randomSwapWord();
    const returnRecipient = own(swapPaybackRecipient(serial, maker));
    const returnTag = own(NoteTag.withAccountTarget(maker));
    const ask = own(new FungibleAsset(wantId, request.amount));
    const returnAssets = own(new NoteAssets([ask]));
    // The standard SWAP storage contains the requested asset, the return recipient digest,
    // the return visibility and tag, and two reserved zero elements.
    const storage = own(new NoteStorage(new FeltArray([
      ...own(ask.vaultKey()).toFelts(), ...own(ask.intoWord()).toFelts(), ...own(returnRecipient.digest()).toFelts(),
      new Felt(BigInt(NoteType.Private)), new Felt(BigInt(returnTag.asU32())), new Felt(0n), new Felt(0n),
    ])));
    const offerRecipient = own(new NoteRecipient(own(new Word(serial)), own(NoteScript.swap()), storage));
    const tag = own(buildSwapTag({ type: 'private', offer: { token: offer.faucetId, amount: offer.amount },
      request: { token: request.faucetId, amount: request.amount } }));
    const offerAssets = own(new NoteAssets([own(new FungibleAsset(offerId, offer.amount))]));
    const note = own(new Note(offerAssets,
      own(new NoteMetadata(maker, NoteType.Private, tag)), offerRecipient));
    const noteId = own(note.id()).toString();

    // NoteDetailsAndTag takes ownership of its arguments in browser WASM. The maker file and
    // the transaction's expected future note must describe the very same recipient and asset.
    const boundBlock = recipe?.boundBlock ?? Number(await client.getSyncHeight());
    const returnDetails = own(new NoteDetails(returnAssets, returnRecipient));
    const returnFile = Uint8Array.from(own(NoteFile.fromExpectedNote(returnDetails, returnTag, boundBlock)).serialize());
    const future = new NoteDetailsAndTag(new NoteDetails(returnAssets, returnRecipient), NoteTag.withAccountTarget(maker));
    const builder = own(await client.feeAwareTransactionRequestBuilder(maker, {
      feeConversionSalt: new Word(recipe?.salt ?? randomSwapWord()), boundBlockNum: boundBlock, approvalExpirationDelta: 32,
    }));
    // The WASM array constructor moves its elements. push borrows the note, which we also export below.
    const outputs = new MidenArrays.NoteArray();
    outputs.push(note);
    const withOffer = own(builder.withOwnOutputNotes(outputs));
    const transaction = own(own(withOffer.withExpectedFutureNotes(new MidenArrays.NoteDetailsAndTagArray([future]))).build());
    const summary = own(await executeForSummaryAtTip(client, makerId, transaction));
    const expiresAt = summaryApprovalExpirationBlockNum(summary);
    if (summaryBoundBlockNum(summary) !== boundBlock || expiresAt !== boundBlock + 32) {
      throw new PilotError('The swap has an unexpected approval window.');
    }
    verifyPaymentAccount(summary, local, 'send');
    const fee = reviewFungibleEffects(summary, { accountId: makerId, feeFaucetId, outputId: noteId,
      changes: [[offer.faucetId, -offer.amount]] });
    if (vault.getBalance(native) < fee + (offer.faucetId === feeFaucetId ? offer.amount : 0n)) {
      throw new PilotError('Insufficient native balance to fund the swap and its transaction fee.');
    }

    const proposalId = own(summary.toCommitment()).toHex();
    const common = { description: '', requiredSignatures: 1, boundBlockNum: boundBlock };
    const proposal: Proposal = { id: proposalId, accountId: makerId, nonce,
      txSummary: btoa(Array.from(summary.serialize(), byte => String.fromCharCode(byte)).join('')),
      metadata: { ...common, proposalType: 'custom', rawProposalType: 'swap_offer' },
      status: 'pending', signatures: [], verification: { status: 'unchecked' } };
    const draft: ReviewedProposal = { proposal, baseCommitment: own(local.to_commitment()).toHex(),
      metadata: { ...common, proposalType: 'swap_offer' }, published: false };
    const offerDetails = own(new NoteDetails(offerAssets, offerRecipient));
    const offerFile = Uint8Array.from(own(NoteFile.fromExpectedNote(offerDetails, tag, boundBlock)).serialize());
    const files: SwapOfferFiles = { proposalId, makerId, noteId, offer, request, offerFile, returnFile };
    return { draft, requestBytes: Uint8Array.from(transaction.serialize()), files, fee, boundBlock, expiresAt };
  } finally {
    for (const handle of handles.reverse()) handle.free?.();
  }
}

/** Rebuild a published offer from the two original files before reusing its existing approval. */
export async function restoreSwapOfferProposal(client: MidenClient, account: Multisig, local: Account, nonce: number,
  files: SwapOfferFiles, txSummaryBase64: string, feeFaucetId: string) {
  const { proposalId, makerId, noteId } = files;
  const offerFile = Uint8Array.from(files.offerFile), returnFile = Uint8Array.from(files.returnFile);
  if (makerId !== account.accountId) throw new PilotError('The saved swap belongs to another maker.');
  const summary = TransactionSummary.deserialize(Uint8Array.from(atob(txSummaryBase64), char => char.charCodeAt(0)));
  const file = NoteFile.deserialize(offerFile);
  const details = file.noteDetails();
  const recipient = details?.recipient();
  const serial = recipient?.serialNum();
  const salt = summarySalt(summary);
  const commitment = summary.toCommitment();
  try {
    if (!serial || commitment.toHex() !== proposalId) throw new PilotError('The saved offer differs from the signed proposal.');
    const boundBlock = summaryBoundBlockNum(summary);
    if (summaryApprovalExpirationBlockNum(summary) !== boundBlock + 32) throw new PilotError('The swap has an unexpected approval window.');
    const built = await buildOffer(client, account, local, nonce, files.offer, files.request, feeFaucetId,
      { serial: serial.toU64s(), boundBlock, salt: salt.toU64s() });
    // The full summary commits to the offer. Its expected future note is local request metadata,
    // so compare both canonical files independently, including target, requested asset, tag and sync hint.
    const sameBytes = (left: Uint8Array, right: Uint8Array) =>
      left.length === right.length && left.every((byte, index) => byte === right[index]);
    if (built.draft.proposal.txSummary !== txSummaryBase64 || built.files.noteId !== noteId ||
        !sameBytes(built.files.offerFile, offerFile) || !sameBytes(built.files.returnFile, returnFile)) {
      throw new PilotError('The saved swap files and terms differ from the signed proposal.');
    }
    return built;
  } finally {
    commitment.free?.(); salt.free?.(); serial?.free?.(); recipient?.free?.(); details?.free?.(); file.free?.(); summary.free?.();
  }
}
