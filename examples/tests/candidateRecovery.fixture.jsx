import React from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { CandidateRecovery } from '../shared/CandidateRecovery';
import { requestCandidateAbandonment as sendCandidateRequest } from '../../sdk/src/miden/candidate-recovery/abandonment';

const root = createRoot(document.getElementById('root'));
let lifetime;

// Inspections and the owner wallet are simulated. Requests use the native Guardian transport intercepted by Playwright.
window.mountCandidate = ({ wallet, accountId, identity }) => {
  lifetime?.abort();
  lifetime = new AbortController();
  const control = window.candidate = { inspections: 0, requests: 0, ownerPrompts: 0, posts: 0, follows: 0 };
  const pause = async stage => {
    if (control.hold === stage) await new Promise(resolve => { control.release = resolve; });
  };
  let acknowledged = false;
  const session = {
    id: accountId, signal: lifetime.signal,
    async inspectExpiredCandidate() {
      control.inspections++;
      await pause('inspection');
      return control.inspection ?? { status: 'eligible', review: { ...identity, observedTip: 161, acceptsSubmissions: control.acceptsSubmissions ?? true } };
    },
    async requestCandidateAbandonment(review, { acceptDependentOperationRisk, saveCheckpoint, signal }) {
      control.requests++;
      if (acceptDependentOperationRisk !== true) throw new Error('The owner must accept the risk to dependent operations.');
      const result = await sendCandidateRequest({
        guardianUrl: location.origin, review, signal, check: () => signal.throwIfAborted(), revalidate: async () => {},
        signer: { publicKey: wallet, async signRequest() {
          control.ownerPrompts++;
          await pause('owner');
          if (control.reply === 'declined') throw new Error('The owner declined the wallet request.');
          return 'fixture-signature';
        } },
        async saveCheckpoint(checkpoint, saving) {
          if (checkpoint.phase === 'acknowledged') await pause('acknowledgement');
          try { await saveCheckpoint(checkpoint, saving); }
          finally { control.settledWrite = checkpoint.phase; }
        },
      });
      acknowledged = result.status === 'acknowledged';
      return result;
    },
    async getCandidateAbandonment() {
      control.follows++;
      await pause('follow');
      return control.outcome ?? { status: acknowledged ? 'waiting' : 'requestUnconfirmed' };
    },
  };
  window.selectJournalOperation = (operation, canonicalNonce) => flushSync(() => {
    root.render(<CandidateRecovery wallet={wallet} session={session} operation={operation} canonicalNonce={canonicalNonce} />);
  });
  window.selectJournalOperation();
};
