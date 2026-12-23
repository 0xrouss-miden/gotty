import type { AccountSnapshot } from '@gotty/miden';

const reasons = {
  missing_notes: 'The Miden node did not return every listed note.',
  search_failed: 'The search for earlier payments was interrupted.',
  import_failed: 'This browser could not import some earlier payments.',
} satisfies Record<NonNullable<AccountSnapshot['recoveryError']>, string>;

export function recoveryStatus(error: AccountSnapshot['recoveryError'], action: 'Refresh' | 'Check status') {
  return error ? `${reasons[error]} Select ${action} to retry.` : 'Gotty is still looking for earlier payments to claim.';
}
