import React from 'react';
import { createRoot } from 'react-dom/client';
import { saveOperation, SavedOperations } from '../../demo/src/ui/operation-journal';
import { WalletPanel } from '../shared/WalletPanel';

window.openOperationHost = ({ mode, wallet, original, swap, payment }) => {
  const root = createRoot(document.getElementById('root'));
  const signal = new AbortController().signal;
  const state = window.selection = { inspections: 0, requests: 0, journalReads: 0, restores: 0 };
  const session = {
    id: original.accountId, address: original.accountId, tokenId: original.accountId, signal,
    async refresh() {
      return { balance: 0n, history: [], notes: [], syncHeight: 90,
        account: { id: original.accountId, nonce: 1n, commitment: original.guardianCommitment, assets: [] },
        guardian: { nonce: 1, commitment: original.guardianCommitment } };
    },
    async close() {},
    async prepareSend({ to, amount }) {
      return { kind: 'send', id: payment.proposalId, operation: payment, recipient: to, amount,
        faucetId: original.accountId, fee: 1n, feeFaucetId: original.accountId };
    },
    cancelReview() {},
    async getOperationStatus(handle) {
      state.journalReads++;
      state.lastStatus = handle;
      return { status: 'pending' };
    },
    async restoreSwapOffer({ operation }) {
      state.restores++;
      state.lastRestore = operation;
      throw new Error('Stopped before creation approval');
    },
    async inspectExpiredCandidate(operation, { signal: reading }) {
      state.inspections++;
      state.reading = reading;
      if (state.hold) await new Promise(resolve => { state.finish = resolve; });
      return { status: 'eligible', review: { ...operation, candidateTimestamp: '2026-12-01T12:00:00Z', prevCommitment: original.guardianCommitment,
        newCommitment: original.proposalId, boundBlock: operation.scanFrom, boundBlockCommitment: original.guardianCommitment,
        acceptsSubmissions: true, observedTip: operation.approvalExpiresAt + 1 } };
    },
    async requestCandidateAbandonment() { state.requests++; throw new Error('Unexpected owner request'); },
  };
  if (mode === 'journal') {
    saveOperation(original, signal);
    root.render(<SavedOperations wallet={session} evmAddress={wallet} busy={false} runOwnerAction={action => action()} />);
  } else {
    sessionStorage.setItem(`gotty.example.swap-fill.v1.${wallet}.${session.id}`, JSON.stringify(swap));
    window.connectFixtureSession = async ({ onOperationUpdate }) => {
      window.recordFixtureOperation = handle => onOperationUpdate(handle, signal);
      return session;
    };
    root.render(<WalletPanel address={wallet} source="test-wallet" getWallet={async () => ({})} disconnect={async () => {}} disconnectLabel="Disconnect" />);
  }
};
