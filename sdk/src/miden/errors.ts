export class PilotError extends Error {}

export class AccountSelectionRequiredError extends PilotError {
  readonly accountIds: readonly string[];

  constructor(accountIds: readonly string[]) {
    super('Choose which Miden account to recover.');
    this.name = 'AccountSelectionRequiredError';
    this.accountIds = Object.freeze([...accountIds]);
  }
}
