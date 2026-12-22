import type { FormEvent } from 'react';
import type { FungibleAmount, SwapAsset } from '@gotty/miden';
import { parseAmount } from '@gotty/miden/miden/amount';
import { mergeOperationHandle } from '@gotty/miden/operations';
import { sameSendAssets, saveSendBackup, type SendAssets, type SendBackup, type SendFile } from '../fungibleSendBackup';
import type { PieceClaimInput } from '../NonFungibleClaim';
import type { PrivateSendReview } from './state';
import type { Panel } from './useMidenPanel';

function checkSendFile(review: PrivateSendReview | undefined, file: SendFile): asserts review is PrivateSendReview {
  if (!review || review.senderId !== file.senderId || review.recipientId !== file.recipientId ||
      review.id !== file.proposalId || review.noteId !== file.noteId || !sameSendAssets(review, file)) {
    throw new Error('The sender backup does not match the reviewed private transfer.');
  }
}

/** Prepare a payment or a claim for review. Nothing is signed here. */
export function transferActions({ address, update, run, withDisclosure, preparePrivateReview }: Panel) {
  function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    void run('Preparing transfer…', async (session, current) => {
      const review = await session.prepareSend({ to: String(data.get('recipient')), amount: parseAmount(String(data.get('amount'))) });
      update(current, { review });
    });
  }
  function claim(noteId: string, expected?: SwapAsset) {
    void run('Preparing claim…', (session, current) => preparePrivateReview(current, async confirmDisclosure => {
      const review = await session.prepareClaim(noteId, { faucetId: expected?.faucetId, confirmDisclosure });
      if (expected && (review.kind !== 'claim' || review.noteId !== noteId || review.amount !== expected.amount || review.faucetId !== expected.faucetId)) {
        session.cancelReview(review.id);
        throw new Error('The claim differs from the verified swap return.');
      }
      return review;
    }));
  }
  function preparePrivateSend(to: string, selection: SendAssets) {
    void run('Preparing private asset send…', (session, current) => preparePrivateReview(current, async confirmDisclosure => {
      let review: PrivateSendReview | undefined;
      const options = {
        to, confirmDisclosure, signal: current.lifetime.signal,
        async saveNoteFile(file: SendFile, signal: AbortSignal) {
          checkSendFile(review, file);
          const saved = await saveSendBackup(address, review.operation, signal, file);
          update(current, { latestSend: saved });
        },
      };
      review = 'asset' in selection
        ? await session.preparePrivateNonFungibleSend({ ...options, asset: selection.asset })
        : await session.preparePrivateFungibleSend({ ...options, assets: selection.assets });
      if ('asset' in selection && (review.senderId !== session.id || review.recipientId !== to || !sameSendAssets(selection, review))) {
        session.cancelReview(review.id);
        throw new Error('The transfer differs from the selected vault asset or recipient.');
      }
      return review;
    }));
  }
  function restorePrivateSend({ operation, file }: SendBackup) {
    void run('Checking the published private transfer…', async (session, current) => {
      const review = await withDisclosure<PrivateSendReview>(current, confirmDisclosure => {
        const options = { operation, confirmDisclosure, signal: current.lifetime.signal };
        return 'asset' in file
          ? session.restoreSignedPrivateNonFungibleSend({ ...options, file })
          : session.restoreSignedPrivateFungibleSend({ ...options, file });
      }, true);
      if (!review) return;
      try {
        checkSendFile(review, file);
        const handle = mergeOperationHandle(operation, review.operation);
        const saved = await saveSendBackup(address, handle, current.lifetime.signal, file);
        if (saved.operation.txId) {
          update(current, { latestSend: saved });
          throw new Error('This approval already has a saved transaction. Check its funding receipt.');
        }
        update(current, { review, latestSend: saved, signedReviewId: review.id, restoredApprovalId: review.id });
      } catch (failure) { session.cancelReview(review.id); throw failure; }
    });
  }
  function prepareNonFungibleClaim(input: PieceClaimInput) {
    void run('Preparing private non-fungible claim…', (session, current) => preparePrivateReview(current, confirmDisclosure =>
      session.preparePrivateNonFungibleClaim({ ...input, confirmDisclosure, signal: current.lifetime.signal })));
  }
  function prepareFungibleClaim({ noteId, file, expectedAssets }: { noteId: string; file: File; expectedAssets: FungibleAmount[] }) {
    void run('Preparing private asset claim…', async (session, current) => {
      const noteBytes = new Uint8Array(await file.arrayBuffer());
      session.signal.throwIfAborted();
      await preparePrivateReview(current, confirmDisclosure => session.preparePrivateFungibleClaim({
        noteId, noteBytes, expectedAssets, confirmDisclosure, signal: current.lifetime.signal,
      }));
    });
  }

  return { send, claim, preparePrivateSend, restorePrivateSend, prepareNonFungibleClaim, prepareFungibleClaim };
}
