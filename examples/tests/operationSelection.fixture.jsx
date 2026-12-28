import React from 'react';
import { ApprovalPublicationError, LocalProverUnavailableError, WalletRequestError } from '@gotty/miden/miden/errors';
import { createRoot } from 'react-dom/client';
import { saveOperation } from '../../demo/src/operation-store.ts';
import { SavedOperations, useSavedOperations } from '../../demo/src/ui/operation-journal';
import { Dashboard, ReviewDialog } from '../../demo/src/ui/dashboard';
import { WalletPanel } from '../shared/WalletPanel';

function JournalHost({ session, wallet, snapshot }) {
  const journal = useSavedOperations(session, false, snapshot?.pending);
  return <>
    {snapshot && <Dashboard wallet={session} evmAddress={wallet} snapshot={snapshot} busy={false}
      pendingOperations={journal.pendingOperations} />}
    <SavedOperations wallet={session} evmAddress={wallet} busy={false} runOwnerAction={action => action()}
      journal={journal} observedBlock={snapshot?.syncHeight} canonicalNonce={snapshot?.guardian.nonce} />
  </>;
}

window.openOperationHost = ({ mode, wallet, original, swap, payment, history = [] }) => {
  const root = createRoot(document.getElementById('root'));
  const signal = new AbortController().signal;
  const state = window.selection = { inspections: 0, requests: 0, journalReads: 0, restores: 0, resumes: 0 };
  function retrySigned(proposalId, progress) {
    if (proposalId !== payment.proposalId || state.cancelledProposal) throw new Error('Review unavailable');
    if (++state.resumes === 1) throw new LocalProverUnavailableError();
    progress('proving');
    state.retryProof = true;
    throw new LocalProverUnavailableError();
  }
  const session = {
    id: original.accountId, address: original.accountId, tokenId: original.accountId, signal,
    async refresh() {
      if (state.refreshFailed) throw new Error('Status unavailable');
      const notes = mode === 'wallet-claim' ? [{ id: 'public-note', amount: 100n, sender: original.accountId }] : [];
      return { balance: state.balance ?? 0n, history: [], notes, syncHeight: state.height ?? 90, pending: Boolean(state.pending),
        expired: state.expired, retryProof: state.retryProof, historyUnavailable: state.historyUnavailable, recoveryIncomplete: Boolean(state.recoveryError), recoveryError: state.recoveryError,
        receipt: state.pending ? undefined : state.checkoutReceipt ?? (mode === 'wallet-submitted' && state.requests ? { proposalId: payment.proposalId }
          : state.height === undefined ? { proposalId: original.proposalId, txId: original.txId, block: 89 } : undefined),
        account: { id: original.accountId, nonce: 1n, commitment: original.guardianCommitment, assets: [] },
        guardian: { nonce: 1, commitment: original.guardianCommitment } };
    },
    async close() {},
    async prepareSend({ to, amount }) {
      if (state.prepareFailed) throw new Error('Insufficient funds for this payment.');
      return { kind: 'send', id: payment.proposalId, operation: payment, recipient: to, amount, expiresAt: payment.approvalExpiresAt,
        faucetId: original.accountId, fee: 1n, feeFaucetId: original.accountId };
    },
    async prepareClaim(noteId) {
      return { kind: 'claim', id: payment.proposalId, operation: payment, noteId, amount: 100n, expiresAt: payment.approvalExpiresAt,
        faucetId: original.accountId, fee: 1n, feeFaucetId: original.accountId };
    },
    cancelReview(proposalId) { state.cancelledProposal = proposalId; },
    async resumeSignedApproval(proposalId, _signal, progress) {
      if (mode !== 'wallet-signed' || state.requests !== 1) throw new Error('Unexpected resume');
      retrySigned(proposalId, progress);
    },
    async authorize(proposalId, _signal, progress) {
      if (mode === 'wallet-restored') return retrySigned(proposalId, progress);
      if (mode === 'wallet-unknown' || mode === 'wallet-rejected' || mode === 'wallet-submitted' || mode === 'wallet-claim') {
        // The SDK saves the proposal before asking the wallet. No transaction exists yet.
        const { txId, txExpiresAt, ...approval } = payment;
        await window.recordFixtureOperation(approval);
      }
      state.requests++;
      if (mode === 'wallet-submitted' || mode === 'wallet-claim') {
        await window.recordFixtureOperation(payment);
        state.broadcast = true;
        throw new Error('Submission interrupted');
      }
      if (mode === 'wallet-signed') throw new ApprovalPublicationError(proposalId, new Error('Lost approval response'));
      if (mode === 'wallet-unknown') throw { message: 'private fixture detail' };
      if (mode === 'wallet-rejected') throw new WalletRequestError('wallet_request_rejected', 4001, new Error('private fixture detail'));
      throw new Error('Unexpected signing request');
    },
    async getOperationStatus(handle) {
      state.journalReads++;
      state.lastStatus = handle;
      if (state.lookupFailed) throw new Error('Receipt lookup unavailable');
      if (state.replaced) return { status: 'replaced' };
      if (mode === 'history' && handle.proposalId !== original.proposalId) {
        return { status: 'confirmed', receipt: { proposalId: handle.proposalId, txId: handle.txId, block: 128 } };
      }
      if (state.settled) return { status: 'confirmed', receipt: { proposalId: handle.proposalId, txId: handle.txId, block: state.block ?? 128 } };
      return { status: 'pending' };
    },
    async prepareSwapFill({ noteId }) {
      const pay = { faucetId: original.accountId, amount: 100n };
      return { kind: 'swap-fill', noteId, id: payment.proposalId, operation: payment, expiresAt: payment.approvalExpiresAt,
        makerId: original.accountId, paybackNoteId: original.proposalId, fee: 1n, feeFaucetId: original.accountId,
        pay, receive: { ...pay, faucetId: '0x' + '33'.repeat(15) } };
    },
    async restoreSwapOffer({ operation, files }) {
      state.restores++;
      state.lastRestore = operation;
      if (mode === 'wallet-restored') return { kind: 'swap-offer', id: operation.proposalId, operation, expiresAt: operation.approvalExpiresAt,
        makerId: files.makerId, noteId: files.noteId, offer: files.offer, request: files.request, fee: 1n, feeFaucetId: original.accountId };
      throw new Error('Stopped before creation approval');
    },
    async inspectExpiredCandidate(operation, { signal: reading }) {
      state.inspections++;
      state.reading = reading;
      if (state.replaced) return { status: 'replaced' };
      if (state.retained) return { status: 'retained' };
      if (state.hold) await new Promise(resolve => { state.finish = resolve; });
      return { status: 'eligible', review: { ...operation, candidateTimestamp: '2026-12-01T12:00:00Z', prevCommitment: original.guardianCommitment,
        newCommitment: original.proposalId, boundBlock: operation.scanFrom, boundBlockCommitment: original.guardianCommitment,
        acceptsSubmissions: true, observedTip: operation.approvalExpiresAt + 1 } };
    },
    async requestCandidateAbandonment() { state.requests++; throw new Error('Unexpected owner request'); },
  };
  if (mode === 'dashboard') {
    async function refresh() {
      root.render(<Dashboard wallet={session} evmAddress={wallet} snapshot={await session.refresh()} busy={false}
        pendingOperations={[]} refresh={refresh} />);
    }
    void refresh();
  } else if (mode === 'review') {
    const { txId, txExpiresAt, ...approval } = original;
    const review = { kind: 'claim', id: original.proposalId, operation: approval, expiresAt: original.approvalExpiresAt, visibility: 'public',
      noteId: txId, amount: 10000n, fee: 126n, faucetId: session.tokenId, feeFaucetId: session.tokenId };
    window.showReview = (observedBlock, resumeApproval = false) => {
      root.render(<ReviewDialog review={review} accountAddress={session.address} observedBlock={observedBlock}
        resumeApproval={resumeApproval} proving="remote" cancel={() => root.render(null)} authorize={() => { state.requests++; }} />);
    };
    window.showReview(original.approvalExpiresAt - 1);
  } else if (mode === 'pending') {
    saveOperation(original, signal);
    window.showHeight = (syncHeight, pending = true, nonce = 1) => {
      state.settled = !pending;
      const snapshot = { syncHeight, pending, guardian: { nonce }, account: { id: original.accountId, assets: [] },
        balance: 0n, history: [], notes: [{ id: 'test-note', amount: 10000n, sender: original.accountId }] };
      root.render(<JournalHost session={session} wallet={wallet} snapshot={snapshot} />);
    };
    window.showHeight(original.approvalExpiresAt);
  } else if (mode === 'journal' || mode === 'history') {
    for (const handle of history) saveOperation(handle, signal);
    saveOperation(original, signal);
    root.render(<JournalHost session={session} wallet={wallet} />);
  } else {
    const swapKey = `gotty.example.swap-fill.v1.${wallet.toLowerCase()}.${session.id}`;
    window.saveFixtureSwap = handle => sessionStorage.setItem(swapKey, JSON.stringify(handle));
    window.readFixtureSwap = () => JSON.parse(sessionStorage.getItem(swapKey));
    if (swap) window.saveFixtureSwap(swap);
    window.connectFixtureSession = async ({ onOperationUpdate }) => {
      window.recordFixtureOperation = handle => onOperationUpdate(handle, signal);
      return session;
    };
    root.render(<WalletPanel address={wallet} source="test-wallet" getWallet={async () => ({})} disconnect={async () => {}} disconnectLabel="Disconnect" />);
  }
};
