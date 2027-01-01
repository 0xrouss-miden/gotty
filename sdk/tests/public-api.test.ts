import assert from 'node:assert/strict';
import { test } from 'node:test';

// Keep the runtime surface of dev.0 independent of the current package manifest.
// TypeScript checks the names in source. Node loads the compiled package exports.
function exposes<T extends object>(entry: T, ...names: (keyof T)[]) {
  assert.deepEqual(Object.keys(entry).sort(), names.map(String).sort(), 'Unexpected SDK export surface');
  for (const name of names) assert.notEqual(entry[name], undefined, `Missing SDK export ${String(name)}`);
}

test('all nine package entry points retain the named exports used by existing apps', async () => {
  const errors = [
    'AccountConflictError', 'AccountSelectionRequiredError', 'ApprovalPublicationError', 'GuardianCompatibilityError',
    'GuardianSessionEndedError', 'GuardianUnavailableError', 'InsufficientBalanceError', 'LocalProverUnavailableError', 'PilotError',
    'PrivateClaimUnavailableError', 'RecallUnavailableError', 'ReviewCanceledError', 'ReviewExpiredError', 'ReviewPreflightError', 'RpcUnavailableError',
    'SpendingSignatureRejectedError', 'WalletRequestError',
  ] as const;
  const amounts = ['formatAmount', 'parseAmount'] as const;
  const root = await import('@gotty/miden');
  exposes(root, ...errors, ...amounts, 'checkMidenNetwork', 'inspectGuardianSwitch', 'connectEvmSigner', 'connectMiden',
    'fromEip1193', 'fromTypedDataSigner', 'getPrivateNoteInbox', 'getMidenAsset', 'midenTestnet', 'midenMainnet');
  exposes(await import('@gotty/miden/operations'), 'isIncludedReceipt', 'mergeOperationHandle', 'parseOperationHandle', 'waitForInclusion');
  exposes(await import('@gotty/miden/dapp'), 'PaymentHostError', 'attachPaymentFrame', 'connectPaymentHost', 'isPaymentRequestId', 'waitForPaymentStatus',
    'createPaymentJournal', 'createPrivatePaymentOutbox', 'toMidenAccountId', 'toTestnetAccountId');
  exposes(await import('@gotty/miden/wallet-adapter'), 'GottyPaymentOutputError', 'GottyPaymentStatusError',
    'GottyPrivateClaimUnavailableError', 'GottyWalletAdapter');
  exposes(await import('@gotty/miden/dynamic'), 'fromDynamicWallet', 'requireDynamicUser', 'verifiedEvmWallets');
  exposes(await import('@gotty/miden/signer'), 'connectGuardianSigner');
  const miden = await import('@gotty/miden/miden');
  exposes(miden, ...errors, ...amounts, 'MidenPilotWallet');
  exposes(await import('@gotty/miden/miden/amount'), ...amounts, 'validateAmount');
  const constructors = await import('@gotty/miden/miden/errors');
  exposes(constructors, ...errors);
  // Hosts can catch a session error through any of the three public entry points.
  for (const name of errors) {
    assert.equal(root[name], constructors[name]);
    assert.equal(miden[name], constructors[name]);
  }
});
