import { countPrompt, scenario, word } from './scenario.mjs';

// The demo saves both checkpoints in IndexedDB. Only the Guardian and wallet replies are simulated.
export const candidateRecovery = {
  async inspectExpiredCandidate({ scanFrom, ...identity }) {
    scenario.inspections = (scenario.inspections ?? 0) + 1;
    return { status: 'eligible', review: {
      ...identity, txId: word(98), prevCommitment: word(91), newCommitment: word(92),
      boundBlock: scanFrom, boundBlockCommitment: word(93), candidateTimestamp: '2026-12-03T01:02:03Z',
      observedTip: 131, acceptsSubmissions: true,
    } };
  },
  async requestCandidateAbandonment(review, { saveCheckpoint, acceptDependentOperationRisk, signal }) {
    if (!acceptDependentOperationRisk) throw new Error('Missing consent');
    const { observedTip, acceptsSubmissions, ...identity } = review;
    if (observedTip <= identity.approvalExpiresAt || !acceptsSubmissions) throw new Error('Unexpected candidate');
    await saveCheckpoint({ ...identity, phase: 'prepared' }, signal);
    countPrompt('abandon');
    const checkpoint = { ...identity, phase: 'acknowledged', guardianState: 'pending', abandonRequestedAt: '2026-12-03T01:03:00Z' };
    await saveCheckpoint(checkpoint, signal);
    return { status: 'acknowledged', checkpoint, persisted: true };
  },
  async getCandidateAbandonment(checkpoint, { signal }) {
    signal.throwIfAborted();
    if (checkpoint.txId !== word(98) || checkpoint.phase !== 'acknowledged') throw new Error('Wrong candidate');
    return { status: scenario.candidateStatus ?? 'waiting' };
  },
};
