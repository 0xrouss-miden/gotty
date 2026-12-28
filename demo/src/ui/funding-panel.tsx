import { lazy, Suspense, useSyncExternalStore } from 'react';
import { PilotError, type Review } from '@gotty/miden';
import type { FundAccountProps } from '../funding/fund-account.tsx';
import { fundingKey, hasFunding } from '../funding/transfer-journal.ts';
import { ErrorMessage, Modal } from './shared.tsx';

type Props = Omit<FundAccountProps, 'claim'> & {
  prepare: (action: (connected: FundAccountProps['wallet']) => Promise<Review>, showError: (message: string) => void) => Promise<void>;
};

function FundingUnavailable({ open, close }: Pick<Props, 'open' | 'close'>) {
  const notice = <ErrorMessage>Could not load funding. Your saved transfers are unchanged. Reload the page when ready to try again.</ErrorMessage>;
  return open ? <Modal title="Fund account" onClose={close}>{notice}</Modal> : notice;
}

// Let Vite drop the entire session on the setup page when Dynamic is unconfigured.
const FundAccount = /* @__PURE__ */ lazy(() => import('../funding/fund-account.tsx').catch(() => ({ default: FundingUnavailable })));

function subscribe(onChange: () => void) {
  window.addEventListener('storage', onChange);
  return () => window.removeEventListener('storage', onChange);
}

// Another tab can start the first deposit before this tab loads the funding UI.
export function FundingPanel({ prepare, ...props }: Props) {
  const key = fundingKey(props.binding.selected.address, props.wallet.id);
  const pending = useSyncExternalStore(subscribe, () => hasFunding(key));
  if (!props.open && !pending) return null;

  const claim: FundAccountProps['claim'] = (noteId, amount, faucetId, showError) => void prepare(async connected => {
    const next = await connected.prepareClaim(noteId, { faucetId });
    if (next.kind === 'claim' && next.visibility === 'public' && next.amount === amount &&
        next.noteId === noteId && next.faucetId === faucetId) return next;
    connected.cancelReview(next.id);
    throw new PilotError('This claim does not match the delivered note.');
  }, showError);

  return <Suspense fallback={<p role="status">Loading funding routes…</p>}>
    <FundAccount {...props} claim={claim} />
  </Suspense>;
}
