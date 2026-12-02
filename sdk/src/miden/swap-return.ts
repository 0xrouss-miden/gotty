import {
  AccountId, Note, NoteFile, NoteId, NoteMetadata, NoteTag, NoteType,
  type BlockHeader, type MidenClient, type NoteInclusionProof, type RpcClient,
} from '@miden-sdk/miden-sdk';
import { whileActive } from '../lifetime.ts';
import { PilotError } from './errors.ts';
import { storeAuthenticatedNote } from './private-notes.ts';
import { readTerms, swapPaybackRecipient } from './swap.ts';
import type { SwapReturnDisclosure, SwapReturnImport, SwapReturnOptions } from './swap-return-types.ts';
import type { SwapOfferFiles } from './types.ts';
export type { SwapReturnDisclosure, SwapReturnImport, SwapReturnOptions } from './swap-return-types.ts';

type ReturnRpc = Pick<RpcClient, 'getNotesById' | 'getBlockHeaderByNumber' | 'getNullifierCommitHeight' | 'syncNotes'>;

function matchesEncoding(file: NoteFile, bytes: Uint8Array): boolean {
  const encoded = file.serialize();
  return encoded.length === bytes.length && encoded.every((byte, index) => byte === bytes[index]);
}

function readFiles(makerId: string, options: Pick<SwapReturnOptions, 'noteId' | 'offerFile' | 'returnFile'>) {
  let offerFile: NoteFile, returnFile: NoteFile, id: NoteId;
  try {
    offerFile = NoteFile.deserialize(options.offerFile);
    returnFile = NoteFile.deserialize(options.returnFile);
    id = NoteId.fromHex(options.noteId);
  } catch {
    throw new PilotError('Supply the original swap offer ID and its saved offer and return files.');
  }
  // The maker can hand the saved offer bytes to the taker after inclusion. Reject fields the decoder silently discarded.
  if (!matchesEncoding(offerFile, options.offerFile) || !matchesEncoding(returnFile, options.returnFile)) {
    throw new PilotError('The maker backup must contain the original encoding of both note files.');
  }
  const details = offerFile.noteDetails(), saved = returnFile.noteDetails();
  const boundBlock = offerFile.afterBlockNum(), returnBlock = returnFile.afterBlockNum();
  if (!details || !saved || boundBlock === undefined || returnBlock === undefined) {
    throw new PilotError('The maker backup requires the two expected note files saved before funding.');
  }
  if (returnBlock !== boundBlock) throw new PilotError('The two saved notes have a different creation block hint.');
  const maker = AccountId.fromHex(makerId);
  const terms = readTerms(details);
  if (offerFile.noteTag()?.asU32() !== terms.tag) throw new PilotError('The saved offer tag differs from the swap asset pair.');
  const offer = new Note(details.assets(), new NoteMetadata(maker, NoteType.Private, new NoteTag(terms.tag)), details.recipient());
  const noteId = id.toString();
  if (offer.id().toString() !== noteId) {
    throw new PilotError('The original offer ID does not match this maker and private SWAP.');
  }
  const tag = NoteTag.withAccountTarget(maker).asU32();
  const recipient = swapPaybackRecipient(terms.serial, maker);
  const digest = recipient.digest().toHex();
  if (terms.paybackDigest !== digest || terms.paybackTag !== BigInt(tag) ||
      returnFile.noteTag()?.asU32() !== tag || saved.recipient().digest().toHex() !== digest) {
    throw new PilotError('The saved return does not match the private P2ID for this offer and maker.');
  }
  const assets = saved.assets();
  const [asset, extra] = assets.fungibleAssets();
  if (!asset || extra || assets.nonFungibleAssets().length || asset.faucetId().toString() !== terms.pay.faucetId ||
      asset.amount() !== terms.pay.amount) throw new PilotError('The return file does not match the requested swap asset.');
  return { offer, noteId, accountId: maker.toString(), offeredAsset: terms.receive, expectedAsset: terms.pay, recipient, assets, tag, boundBlock };
}

/** Reconstruct both legs from the maker's note files before asking permission to look up the approval. */
export function readSwapBackupTerms(makerId: string, files: SwapOfferFiles, scanFrom: number): Pick<SwapOfferFiles, 'offer' | 'request'> {
  const parsed = readFiles(makerId, files);
  try {
    const { offeredAsset: offer, expectedAsset: request } = parsed;
    if (parsed.boundBlock !== scanFrom) throw new PilotError('The maker backup’s block hint differs from the saved operation.');
    if (files.makerId !== parsed.accountId || files.offer.faucetId !== offer.faucetId || files.offer.amount !== offer.amount ||
        files.request.faucetId !== request.faucetId || files.request.amount !== request.amount) {
      throw new PilotError('The saved swap terms differ from the maker’s note files.');
    }
    return { offer, request };
  } finally {
    parsed.offer.free?.(); parsed.recipient.free?.(); parsed.assets.free?.();
  }
}

function included(note: Note, proof: NoteInclusionProof, header: BlockHeader): boolean {
  const location = proof.location();
  const path = proof.notePath();
  const commitment = note.commitment();
  const root = header.noteRoot();
  try {
    return location.blockNum() === header.blockNum() && path.verify(BigInt(location.blockNoteTreeIndex()), commitment, root);
  } finally {
    root.free?.(); commitment.free?.(); path.free?.(); location.free?.();
  }
}

/** Recover only a uniquely authenticated return in the block which consumed the maker's original offer. */
export async function importSwapReturn(
  client: MidenClient, rpc: ReturnRpc, network: { rpcUrl: string }, makerId: string,
  options: SwapReturnOptions, signal: AbortSignal,
): Promise<SwapReturnImport> {
  signal.throwIfAborted();
  const { offer, noteId, accountId, offeredAsset, expectedAsset, recipient, assets, tag, boundBlock } = readFiles(makerId, options);
  const disclosure: SwapReturnDisclosure = {
    action: 'swap-return', accountId, noteId, offeredAsset, expectedAsset,
    rpc: { url: network.rpcUrl, receives: 'offer-id-nullifier-prefix-return-tag-and-chain-sync' },
  };
  if (typeof options.confirmDisclosure !== 'function' ||
      await whileActive(signal, () => options.confirmDisclosure(disclosure, signal)) !== true) {
    throw new PilotError('Permission is required before looking up this private swap return.');
  }
  signal.throwIfAborted();
  const fetched = await rpc.getNotesById([NoteId.fromHex(noteId)]);
  signal.throwIfAborted();
  if (!fetched.length) return { status: 'awaiting-offer' };
  const [original, extra] = fetched;
  const originalMetadata = original.metadata;
  if (extra || original.noteId.toString() !== noteId || originalMetadata.sender().toString() !== accountId ||
      originalMetadata.noteType() !== NoteType.Private || originalMetadata.tag().asU32() !== offer.metadata().tag().asU32() ||
      original.attachments.length) throw new PilotError('The on-chain SWAP differs from the original private offer.');
  const offerProof = original.inclusionProof;
  const offerBlock = offerProof.location().blockNum();
  const offerHeader = await rpc.getBlockHeaderByNumber(offerBlock);
  signal.throwIfAborted();
  if (!included(offer, offerProof, offerHeader)) throw new PilotError('The offer has no matching inclusion proof.');
  if (boundBlock > offerBlock) throw new PilotError('The maker backup’s block hint is later than the offer’s inclusion.');
  const nullifier = offer.nullifier();
  let block: number | undefined;
  try { block = await rpc.getNullifierCommitHeight(nullifier, offerBlock); }
  finally { nullifier.free?.(); }
  signal.throwIfAborted();
  if (block === undefined) return { status: 'awaiting-fill' };
  if (!Number.isSafeInteger(block) || block < offerBlock || block > 0xffffffff) throw new PilotError('The RPC reported an invalid swap consumption block.');
  const unresolved = { status: 'unresolved' as const, block };
  const scan = await rpc.syncNotes(block, block, [new NoteTag(tag)]).catch(() => undefined);
  signal.throwIfAborted();
  if (!scan || scan.blockTo() !== block) return unresolved;
  const [foundBlock, otherBlock] = scan.blocks();
  if (!foundBlock || otherBlock) return unresolved;
  const scannedHeader = foundBlock.blockHeader();
  if (scannedHeader.blockNum() !== block) return unresolved;
  const header = await rpc.getBlockHeaderByNumber(block).catch(() => undefined);
  signal.throwIfAborted();
  if (!header || header.blockNum() !== block || header.commitment().toHex() !== scannedHeader.commitment().toHex()) return unresolved;

  let match: { note: Note; proof: NoteInclusionProof } | undefined;
  for (const candidate of foundBlock.notes()) {
    const metadata = candidate.metadata();
    if (metadata.noteType() !== NoteType.Private || metadata.tag().asU32() !== tag) continue;
    // Building metadata from the actual sender enforces the empty attachments produced by the standard SWAP.
    const note = new Note(assets, new NoteMetadata(metadata.sender(), NoteType.Private, new NoteTag(tag)), recipient);
    if (candidate.noteId().toString() !== note.id().toString()) continue;
    const proof = candidate.inclusionProof();
    if (!included(note, proof, header) || match) return unresolved;
    match = { note, proof };
  }
  if (!match) return unresolved;
  const imported = await storeAuthenticatedNote(client, match.note, match.proof, signal);
  if (imported.status === 'awaiting-inclusion') return unresolved;
  return { status: imported.status, noteId: imported.noteId, block };
}
