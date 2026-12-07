import React from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { ApprovalPublicationError } from '@gotty/miden/miden/errors';
import { WalletPanel } from '../shared/WalletPanel';

const root = createRoot(document.getElementById('root'));
window.openRecallHost = ({ wallet, accountId, recipient, issuer, creation, recall, noteId, fundingTx, recoveryTx }) => {
  const state = window.payments = { created: 0, recoveries: 0, approvals: 0, resumes: 0, signatures: 0, broadcasts: 0 };
  const pause = async event => {
    if (state.hold === event) await new Promise(resolve => { state.release = resolve; });
  };
  window.connectFixtureSession = async ({ signal, onOperationUpdate }) => {
    let active, retained, verifyCheckpoint;
    state.updateOperation = handle => onOperationUpdate(handle, signal);
    const submitted = async (id, progress, verify) => {
      if (!active || id !== active.id) throw new Error('Wrong reviewed operation');
      const txId = id === creation.proposalId ? fundingTx : recoveryTx;
      const handle = { ...active.operation, txId, txExpiresAt: 142 };
      await onOperationUpdate(handle, signal);
      await pause('after-operation-update');
      await verify(handle, signal);
      await pause('before-broadcast');
      signal.throwIfAborted();
      state.broadcasts++; progress('confirming'); active = undefined;
    };
    const common = { senderId: accountId, recipientId: recipient, faucetId: issuer, feeFaucetId: issuer,
      visibility: 'public', amount: 1_250_000n, fee: 126n, reclaimAtBlock: 150, expiresAt: 143, noteId };
    return {
      id: accountId, address: accountId, tokenId: issuer, signal, async close() {},
      async refresh() { return { balance: 8_000_000n, history: [], notes: [], account: { assets: [] }, guardian: {} }; },
      async prepareRecallableSend(input) {
        state.created++;
        await pause('prepare');
        active = { ...common, kind: 'send', recipient, amount: input.amount, reclaimAtBlock: input.reclaimAtBlock,
          id: creation.proposalId, operation: creation };
        return active;
      },
      async prepareRecall({ operation, noteId: target }) {
        state.recoveries++;
        if (state.failure) throw new Error(state.failure);
        if (target !== noteId || operation.proposalId !== creation.proposalId || (operation.txId && operation.txId !== fundingTx)) {
          throw new Error('The funding transaction and this recallable payment could not be verified.');
        }
        active = { ...common, kind: 'recall', id: recall.proposalId, operation: recall, funding: { txId: fundingTx, block: 120 } };
        return active;
      },
      async authorize(id, _signal, progress, verify) {
        state.approvals++;
        if (!active || id !== active.id) throw new Error('Wrong initial approval');
        verifyCheckpoint = verify;
        await onOperationUpdate(active.operation, signal);
        await verify(active.operation, signal);
        await pause('before-signature');
        signal.throwIfAborted();
        state.signatures++;
        if (state.unknown) { retained = id; throw new ApprovalPublicationError(id, new Error('Lost response')); }
        await submitted(id, progress, verify);
      },
      async resumeSignedApproval(id, _signal, progress) {
        state.resumes++;
        if (id !== retained) throw new Error('No matching retained approval');
        await submitted(id, progress, verifyCheckpoint);
      },
      async getOperationStatus(handle) {
        state.lookup = handle;
        return state.status ?? { status: 'confirmed', receipt: { proposalId: handle.proposalId, ...(handle.txId && { txId: handle.txId, block: 140 }) } };
      },
      cancelReview(id) { if (active?.id === id) active = undefined; },
    };
  };
  flushSync(() => root.render(<WalletPanel address={wallet} source={wallet} getWallet={async () => ({})}
    disconnect={async () => {}} disconnectLabel="Disconnect" />));
};
