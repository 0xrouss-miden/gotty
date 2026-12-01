export class PilotError extends Error {}

export class GuardianSessionEndedError extends PilotError {
  readonly code = 'guardian_session_ended';
  readonly reason: 'expired' | 'revoked' | 'rejected';

  constructor(reason: GuardianSessionEndedError['reason']) {
    const messages = {
      expired: 'Your Miden session expired.',
      revoked: 'Guardian revoked this Miden session.',
      rejected: 'Guardian no longer accepts this Miden session.',
    };
    super(`${messages[reason]} Reconnect to Miden with your selected wallet.`);
    this.name = 'GuardianSessionEndedError';
    this.reason = reason;
  }
}

export class AccountSelectionRequiredError extends PilotError {
  readonly accountIds: readonly string[];

  constructor(accountIds: readonly string[]) {
    super('Choose which Miden account to recover.');
    this.name = 'AccountSelectionRequiredError';
    this.accountIds = Object.freeze([...accountIds]);
  }
}
