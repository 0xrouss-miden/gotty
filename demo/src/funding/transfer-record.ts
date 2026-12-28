import type { FundingEvidence, FundingRecord, FundingRoute, ProviderStatus } from '@gotty/bridge';
import { PilotError } from '@gotty/miden';

// The provider reads a validated record. Storage compares the exact bytes
// reviewed in this tab, including any whitespace and original key ordering.
export type TransferSnapshot = { readonly raw: string; readonly transfer: FundingRecord };
export type SavedTransfer = TransferSnapshot & { route: FundingRoute; evidence: FundingEvidence };
export type UnreadableTransfer = { readonly raw: string; readonly transfer?: undefined };
export type Delivery = Extract<ProviderStatus, { step: 'delivered' }>;
export type ExpectedMint = { faucetId: string; amount: bigint };

// Older tabs still expect the flat Arc record. Other routes use the
// versioned provider record directly.
export function stored(transfer: FundingRecord) {
  const { route, sender, recipient, amount, state } = transfer;
  if (route !== 'circle:arc-testnet:miden-testnet:v1') return transfer;
  if (!state || typeof state !== 'object') throw new PilotError('Invalid Arc transfer.');
  return { route, sender, recipient, amount, ...state };
}

// Older wallets could save a zero hash. Providers retain the attempt and
// omit that placeholder. Ignore it only in the supported checkpoint fields.
function walletPlaceholder(record: Record<string, unknown>, key: string) {
  if (key !== 'hash' && key !== 'approvalHash') return false;
  const hash = record[key];
  if (typeof hash !== 'string' || !/^0x0{64}$/i.test(hash)) return false;
  if (key === 'approvalHash') return 'after' in record && record.action === 'deposit';
  return 'afterBlock' in record || ('after' in record && 'action' in record);
}

function sortedJson(input: unknown) {
  return JSON.stringify(input, (_, value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
    const keys = Object.keys(value).filter(key => !walletPlaceholder(value, key));
    return Object.fromEntries(keys.sort().map(key => [key, value[key]]));
  });
}

export function sameTransfer(left: FundingRecord, right: FundingRecord) {
  return sortedJson(left) === sortedJson(right);
}

function matchesRecord(input: unknown, transfer: FundingRecord) {
  // Providers return the checksummed spelling of a valid lowercase sender.
  if (!input || typeof input !== 'object' || !('sender' in input)) return false;
  const record = input.sender === transfer.sender.toLowerCase() ? { ...input, sender: transfer.sender } : input;
  // Don't silently discard unknown fields when a newer host wrote the record.
  const expected = stored(transfer);
  const json = sortedJson(record);
  return json === sortedJson(expected) || (expected !== transfer && json === sortedJson(transfer));
}

// A failed module download must leave the normal recovery path available.
export async function decodeTransfer(raw: string, sender: string, recipient: string, mint?: ExpectedMint): Promise<SavedTransfer | undefined> {
  let input: unknown;
  try { input = JSON.parse(raw); } catch { return; }
  if (!input || typeof input !== 'object' || !('route' in input)) return;
  if (mint) {
    const output = 'output' in input ? input.output : 'amount' in input && input.amount;
    if (output !== String(mint.amount)) return;
  }
  const { fundingProvider, testnetRoutes } = await import('@gotty/bridge');
  const route = testnetRoutes.find(item => item.id === input.route);
  if (!route || (mint && (route.provider === 'epoch' || route.faucetId !== mint.faucetId))) return;
  const provider = await fundingProvider(route.id);
  try {
    const transfer = provider.parse(input, { sender, recipient });
    if (!matchesRecord(input, transfer)) return;
    return { raw, transfer, route, evidence: provider.evidence(transfer) };
  } catch { return; }
}

export function delivered(status: ProviderStatus): status is Delivery {
  return status.step === 'delivered' && typeof status.noteId === 'string' && /^0x[0-9a-f]{64}$/.test(status.noteId) &&
    status.block !== undefined && Number.isSafeInteger(status.block) && status.block >= 0 && status.block <= 0xffffffff;
}

// Only an index into an existing claim. Offering a new claim requires live checks.
export function decodeDelivery(raw: string | null, transfer: FundingRecord): Delivery | undefined {
  if (!raw) return;
  try {
    const saved = JSON.parse(raw);
    if (saved && delivered(saved) && matchesRecord(saved.transfer, transfer)) {
      return { step: 'delivered', message: 'Checking your saved claim.', transfer, noteId: saved.noteId, block: saved.block };
    }
  } catch { /* An invalid index cannot establish a delivery. */ }
}
