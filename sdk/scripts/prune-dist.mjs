import { readdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

// Only these modules left the flat miden directory after dev.1. TypeScript keeps
// old outputs on a rebuild. Leave anything else for the archive check to report.
const moved = [
  'account-state', 'accounts', 'assets', 'authority', 'candidate-checkpoint', 'candidate-evidence',
  'candidate-request', 'candidate-time', 'candidate-types', 'checkout-swap', 'client-compat', 'custom-send',
  'fungible-send', 'local-proposal', 'local-prover', 'local-prover.worker', 'non-fungible-send', 'note-file',
  'notifications', 'observer', 'operation-handle', 'operations', 'payment', 'payment-account', 'private-notes',
  'private-send', 'private-send-proposal', 'proposal-selection', 'proving', 'public-output', 'recall-types',
  'recallable-note', 'recallable-output', 'review-approval', 'send-options', 'session-types', 'store-browser',
  'store-node', 'swap', 'swap-maker', 'swap-return', 'swap-return-types', 'transaction-id', 'transaction-lifecycle', 'types',
];
const dist = join(import.meta.dirname, '../dist/miden');
const sources = new Set(readdirSync(join(import.meta.dirname, '../src/miden')));
const files = new Set(readdirSync(dist, { withFileTypes: true }).filter(entry => entry.isFile()).map(entry => entry.name));

for (const name of moved) {
  if (sources.has(name + '.ts') || sources.has(name + '.tsx')) continue;
  if (!files.has(name + '.js') || !files.has(name + '.d.ts')) continue;
  unlinkSync(join(dist, name + '.js'));
  unlinkSync(join(dist, name + '.d.ts'));
}
