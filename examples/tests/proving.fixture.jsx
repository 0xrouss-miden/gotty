import React from 'react';
import { createRoot } from 'react-dom/client';
import { GuardianSessionEndedError, PilotError } from '@gotty/miden/miden/errors';
import { WalletPanel } from '../shared/WalletPanel';

const wallet = { address: '0x' + '1'.repeat(40) };
const account = '0x' + '2'.repeat(30);
const note = { id: '0x' + '3'.repeat(64), sender: account, amount: 1n, visibility: 'private' };
const state = window.provingHost = { connections: [], logouts: 0 };

window.connectFixtureSession = async ({ proving, signal, wallet, accountId }) => {
  state.connections.push({ proving, address: wallet.address, accountId });
  const grant = new AbortController();
  const sessionSignal = AbortSignal.any([grant.signal, signal]);
  state.expire = () => grant.abort(new GuardianSessionEndedError('expired'));
  state.suspend = () => grant.abort(new PilotError('The browser suspended this page.'));
  return {
    id: account, address: account, tokenId: account, signal: sessionSignal, async close() {},
    async refresh() { return { balance: 0n, history: [], notes: [note], account: { assets: [] }, guardian: {} }; },
    async prepareClaim(noteId, { confirmDisclosure }) {
      await confirmDisclosure({ action: 'claim', noteId, accountId: account, recipientId: account, faucetId: account, amount: note.amount,
        guardian: { url: 'https://guardian.example', receives: 'full-input-note' },
        rpc: { url: 'https://rpc.example', receives: 'sync-queries-and-proven-transaction', noteLookup: 'input-note-id-if-needed' },
        prover: proving === 'local' ? { mode: 'local' } : { url: 'https://prover.example', receives: 'transaction-witness' },
        validators: { receives: 'transaction-inputs' },
      }, sessionSignal);
      throw new Error('Review declined');
    },
  };
};
createRoot(document.getElementById('root')).render(<WalletPanel address={wallet.address} source="selected-wallet"
  getWallet={async () => wallet} disconnect={async () => { state.logouts++; }} disconnectLabel="Sign out" />);
