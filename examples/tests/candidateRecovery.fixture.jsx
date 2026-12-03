import React from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { CandidateRecovery } from '../shared/CandidateRecovery';

const root = createRoot(document.getElementById('root'));
let lifetime;

// The host owns file import, consent, IndexedDB and export. Only the SDK/owner boundary is simulated.
window.mountCandidate = ({ wallet, accountId, identity }) => {
  lifetime?.abort();
  lifetime = new AbortController();
  const control = window.candidate = { inspections: 0, requests: 0, ownerPrompts: 0, follows: 0 };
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
    async requestCandidateAbandonment(_review, { acceptDependentOperationRisk, saveCheckpoint, signal }) {
      control.requests++;
      if (acceptDependentOperationRisk !== true) throw new Error('The owner must accept the risk to dependent operations.');
      const checkpoint = { ...identity, phase: 'prepared' };
      await saveCheckpoint(checkpoint, signal);
      signal.throwIfAborted();
      control.ownerPrompts++;
      await pause('owner');
      if (control.reply === 'declined') throw new Error('The owner declined the wallet request.');
      if (control.reply === 'unknown') return { status: 'requestUnknown', checkpoint };
      acknowledged = true;
      const receipt = { ...checkpoint, phase: 'acknowledged', guardianState: 'pending', abandonRequestedAt: '2026-12-03T01:02:04Z' };
      try { await saveCheckpoint(receipt, signal); }
      catch { return { status: 'acknowledged', checkpoint: receipt, persisted: false }; }
      return { status: 'acknowledged', checkpoint: receipt, persisted: true };
    },
    async getCandidateAbandonment() {
      control.follows++;
      await pause('follow');
      return control.outcome ?? { status: acknowledged ? 'waiting' : 'requestUnconfirmed' };
    },
  };
  window.selectJournalOperation = operation => flushSync(() => {
    root.render(<CandidateRecovery wallet={wallet} session={session} operation={operation} />);
  });
  window.selectJournalOperation();
};
