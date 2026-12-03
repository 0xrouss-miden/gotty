import React from 'react';
import { createRoot } from 'react-dom/client';
import { PrivateSendRecovery } from '../shared/FungibleSend';

window.mountRecovery = ({ wallet, sender, feeIssuer, receipts }) => {
  const session = {
    id: sender, tokenId: feeIssuer, signal: new AbortController().signal,
    async getOperationStatus(operation) {
      return { status: 'confirmed', receipt: { proposalId: operation.proposalId } };
    },
    async getPrivateSendReceipt({ operation, file }) {
      const receipt = receipts[operation.proposalId];
      return receipt?.noteId === file.noteId && receipt.txId === operation.txId ? receipt : null;
    },
  };
  createRoot(document.getElementById('root')).render(
    <PrivateSendRecovery wallet={wallet} session={session} disabled={false} />
  );
};
