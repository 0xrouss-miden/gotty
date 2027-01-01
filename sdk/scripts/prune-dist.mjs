import { readdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

// TypeScript keeps outputs from older builds. Remove only complete pairs
// for retired modules. Leave unknown files for archive verification.
function retire(folder, moved) {
  const dist = join(import.meta.dirname, '../dist', folder);
  const sources = new Set(readdirSync(join(import.meta.dirname, '../src', folder)));
  const files = new Set(readdirSync(dist, { withFileTypes: true }).filter(entry => entry.isFile()).map(entry => entry.name));

  for (const name of moved) {
    if (sources.has(name + '.ts') || sources.has(name + '.tsx')) continue;
    if (!files.has(name + '.js') || !files.has(name + '.d.ts')) continue;
    unlinkSync(join(dist, name + '.js'));
    unlinkSync(join(dist, name + '.d.ts'));
  }
}

retire('.', ['wallet-output']);
retire('evm', ['preflight']);
retire('dapp', ['account-encoding']);
retire('miden', [
  'account-state', 'accounts', 'assets', 'authority', 'candidate-checkpoint', 'candidate-evidence',
  'candidate-request', 'candidate-time', 'candidate-types', 'checkout-swap', 'client-compat', 'custom-send',
  'fungible-send', 'local-proposal', 'local-prover', 'local-prover.worker', 'non-fungible-send', 'note-file',
  'notifications', 'observer', 'operation-handle', 'operations', 'payment', 'payment-account', 'private-notes',
  'private-send', 'private-send-proposal', 'proposal-selection', 'proving', 'public-output', 'recall-types',
  'recallable-note', 'recallable-output', 'review-approval', 'send-options', 'session-types', 'store-browser',
  'store-node', 'swap', 'swap-maker', 'swap-return', 'swap-return-types', 'transaction-id', 'transaction-lifecycle', 'types',
]);

// Builds made between the initial file moves and the later extractions used these paths.
retire('miden/account', ['notifications']);
retire('miden/notes', ['handles']);
retire('miden/payments', ['recall-types']);
retire('miden/swaps', ['return-types']);
