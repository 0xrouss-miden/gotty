import {
  AccountId, Note, NoteFile, NoteId, NoteMetadata, NoteTag, NoteType,
  type BlockHeader, type MidenClient, type NoteInclusionProof, type RpcClient,
} from '@miden-sdk/miden-sdk';
import { recordScope, matchesRecordScope, type MidenNetworkName } from '../deployment.ts';
import { checkIssuer } from '../asset-metadata.ts';
import { whileActive } from '../../lifetime.ts';
import { PilotError } from '../errors.ts';
import { matchesSerializedBytes, nativeHandleScope, noteAssetCount, withNativeHandles, type OwnNativeHandle } from '../native-handles.ts';
import { storeAuthenticatedNote } from '../notes/private.ts';
import { readTerms, swapPaybackRecipient } from './offer.ts';
import type { SwapOfferFiles, SwapReturnDisclosure, SwapReturnImport, SwapReturnOptions } from './types.ts';

type ReturnRpc = Pick<RpcClient, 'getNotesById' | 'getBlockHeaderByNumber' | 'getNullifierCommitHeight' | 'syncNotes'>;

function readFiles(makerId: string, options: Pick<SwapReturnOptions, 'noteId' | 'offerFile' | 'returnFile'>, own: OwnNativeHandle) {
  let offerFile: NoteFile, returnFile: NoteFile, id: NoteId;
  try {
    offerFile = own(NoteFile.deserialize(options.offerFile));
    returnFile = own(NoteFile.deserialize(options.returnFile));
    id = own(NoteId.fromHex(options.noteId));
  } catch {
    throw new PilotError('Supply the original swap offer ID and its saved offer and return files.');
  }
  // The maker can hand the saved offer bytes to the taker after inclusion. Reject fields the decoder silently discarded.
  if (!matchesSerializedBytes(offerFile, options.offerFile) || !matchesSerializedBytes(returnFile, options.returnFile)) {
    throw new PilotError('The maker backup must contain the original encoding of both note files.');
  }
  const details = offerFile.noteDetails();
  if (details) own(details);
  const saved = returnFile.noteDetails();
  if (saved) own(saved);
  const boundBlock = offerFile.afterBlockNum(), returnBlock = returnFile.afterBlockNum();
  if (!details || !saved || boundBlock === undefined || returnBlock === undefined) {
    throw new PilotError('The maker backup requires the two expected note files saved before funding.');
  }
  if (returnBlock !== boundBlock) throw new PilotError('The two saved notes have a different creation block hint.');
  const maker = own(AccountId.fromHex(makerId));
  const terms = readTerms(details);
  const offerTag = offerFile.noteTag();
  if (!offerTag || own(offerTag).asU32() !== terms.tag) throw new PilotError('The saved offer tag differs from the swap asset pair.');
  const metadata = own(new NoteMetadata(maker, NoteType.Private, offerTag));
  const offer = own(new Note(own(details.assets()), metadata, own(details.recipient())));
  const noteId = id.toString();
  if (own(offer.id()).toString() !== noteId) {
    throw new PilotError('The original offer ID does not match this maker and private SWAP.');
  }
  const tag = own(NoteTag.withAccountTarget(maker)).asU32();
  const recipient = own(swapPaybackRecipient(terms.serial, maker));
  const digest = own(recipient.digest()).toHex();
  const returnTag = returnFile.noteTag();
  if (!returnTag || own(returnTag).asU32() !== tag || terms.paybackDigest !== digest || terms.paybackTag !== BigInt(tag) ||
      own(own(saved.recipient()).digest()).toHex() !== digest) {
    throw new PilotError('The saved return does not match the private P2ID for this offer and maker.');
  }
  const assets = own(saved.assets());
  const [asset] = assets.fungibleAssets().map(own);
  if (!asset || noteAssetCount(assets) !== 1 || own(asset.faucetId()).toString() !== terms.pay.faucetId ||
      asset.amount() !== terms.pay.amount) throw new PilotError('The return file does not match the requested swap asset.');
  return { offer, noteId, accountId: maker.toString(), offeredAsset: terms.receive, expectedAsset: terms.pay, recipient, assets, tag, boundBlock };
}

/** Reconstruct both legs from the maker's note files before asking permission to look up the approval. */
export function readSwapBackupTerms(makerId: string, files: SwapOfferFiles, scanFrom: number): Pick<SwapOfferFiles, 'offer' | 'request'> {
  return withNativeHandles(own => {
    const parsed = readFiles(makerId, files, own);
    const { offeredAsset: offer, expectedAsset: request } = parsed;
    if (parsed.boundBlock !== scanFrom) throw new PilotError('The maker backup’s block hint differs from the saved operation.');
    if (files.makerId !== parsed.accountId || files.offer.faucetId !== offer.faucetId || files.offer.amount !== offer.amount ||
        files.request.faucetId !== request.faucetId || files.request.amount !== request.amount) {
      throw new PilotError('The saved swap terms differ from the maker’s note files.');
    }
    return { offer, request };
  });
}

function included(note: Note, proof: NoteInclusionProof, header: BlockHeader): boolean {
  return withNativeHandles(own => {
    const location = own(proof.location());
    return location.blockNum() === header.blockNum() &&
      own(proof.notePath()).verify(BigInt(location.blockNoteTreeIndex()), own(note.commitment()), own(header.noteRoot()));
  });
}

/** Recover only a uniquely authenticated return in the block which consumed the maker's original offer. */
export async function importSwapReturn(
  client: MidenClient, rpc: ReturnRpc, network: { rpcUrl: string; network?: MidenNetworkName }, makerId: string,
  options: SwapReturnOptions, signal: AbortSignal, verifyDeployment?: () => Promise<string>,
): Promise<SwapReturnImport> {
  signal.throwIfAborted();
  const scope = nativeHandleScope(), { own } = scope;
  try {
    const selected = network.network ?? 'testnet';
    if (!matchesRecordScope(options, selected)) throw new PilotError('This swap backup belongs to a different network.');
    const { offer, noteId, accountId, offeredAsset, expectedAsset, recipient, assets, tag, boundBlock } = readFiles(makerId, options, own);
    checkIssuer(offeredAsset.faucetId, selected);
    checkIssuer(expectedAsset.faucetId, selected);
    const disclosure: SwapReturnDisclosure = {
      ...recordScope(selected), action: 'swap-return', accountId, noteId, offeredAsset, expectedAsset,
      rpc: { url: network.rpcUrl, receives: 'offer-id-nullifier-prefix-return-tag-and-chain-sync' },
    };
    if (typeof options.confirmDisclosure !== 'function' ||
        await whileActive(signal, () => options.confirmDisclosure(disclosure, signal)) !== true) {
      throw new PilotError('Permission is required before looking up this private swap return.');
    }
    signal.throwIfAborted();
    await verifyDeployment?.();
    signal.throwIfAborted();
    const fetched = (await rpc.getNotesById([NoteId.fromHex(noteId)])).map(own);
    signal.throwIfAborted();
    if (!fetched.length) return { status: 'awaiting-offer' };
    const [original, extra] = fetched;
    const originalMetadata = own(original.metadata);
    if (extra || own(original.noteId).toString() !== noteId || own(originalMetadata.sender()).toString() !== accountId ||
        originalMetadata.noteType() !== NoteType.Private || own(originalMetadata.tag()).asU32() !== own(own(offer.metadata()).tag()).asU32() ||
        original.attachments.map(own).length) throw new PilotError('The on-chain SWAP differs from the original private offer.');
    const offerProof = own(original.inclusionProof);
    const offerBlock = own(offerProof.location()).blockNum();
    const offerHeader = own(await rpc.getBlockHeaderByNumber(offerBlock));
    signal.throwIfAborted();
    if (!included(offer, offerProof, offerHeader)) throw new PilotError('The offer has no matching inclusion proof.');
    if (boundBlock > offerBlock) throw new PilotError('The maker backup’s block hint is later than the offer’s inclusion.');
    const block = await rpc.getNullifierCommitHeight(own(offer.nullifier()), offerBlock);
    signal.throwIfAborted();
    if (block === undefined) return { status: 'awaiting-fill' };
    if (!Number.isSafeInteger(block) || block < offerBlock || block > 0xffffffff) throw new PilotError('The RPC reported an invalid swap consumption block.');
    const unresolved = { status: 'unresolved' as const, block };
    const scan = await rpc.syncNotes(block, block, [new NoteTag(tag)]).catch(() => undefined);
    if (scan) own(scan);
    signal.throwIfAborted();
    if (!scan || scan.blockTo() !== block) return unresolved;
    const [foundBlock, otherBlock] = scan.blocks().map(own);
    if (!foundBlock || otherBlock) return unresolved;
    const scannedHeader = own(foundBlock.blockHeader());
    if (scannedHeader.blockNum() !== block) return unresolved;
    const header = await rpc.getBlockHeaderByNumber(block).catch(() => undefined);
    if (header) own(header);
    signal.throwIfAborted();
    if (!header || header.blockNum() !== block || own(header.commitment()).toHex() !== own(scannedHeader.commitment()).toHex()) return unresolved;

    let match: { note: Note; proof: NoteInclusionProof } | undefined;
    for (const candidate of foundBlock.notes().map(own)) {
      const metadata = own(candidate.metadata());
      if (metadata.noteType() !== NoteType.Private || own(metadata.tag()).asU32() !== tag) continue;
      // Building metadata from the actual sender enforces the empty attachments produced by the standard SWAP.
      const clean = own(new NoteMetadata(own(metadata.sender()), NoteType.Private, own(new NoteTag(tag))));
      const note = own(new Note(assets, clean, recipient));
      if (own(candidate.noteId()).toString() !== own(note.id()).toString()) continue;
      const proof = own(candidate.inclusionProof());
      if (!included(note, proof, header) || match) return unresolved;
      match = { note, proof };
    }
    if (!match) return unresolved;
    const imported = await storeAuthenticatedNote(client, match.note, match.proof, signal);
    signal.throwIfAborted();
    if (imported.status === 'awaiting-inclusion') return unresolved;
    return { status: imported.status, noteId: imported.noteId, block };
  } finally { scope.close(); }
}
