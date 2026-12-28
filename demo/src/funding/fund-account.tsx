import { useEffect, useRef, useState, type ReactNode } from 'react';
import { CheckCircle2, Clock3, RefreshCw } from 'lucide-react';
import { testnetRoutes } from '@gotty/bridge';
import { formatUnits } from 'viem';
import { ErrorMessage, Modal } from '../ui/shared.tsx';
import { DepositActions, DepositForm, DepositTerms, FundingRoutes, HashRecovery, providerName } from './deposit-review.tsx';
import { useFundingTransfer, type FundingOptions } from './use-funding-transfer.ts';

export type FundAccountProps = FundingOptions & {
  canClaim: boolean;
  error?: string;
  show: () => void;
};

// A status refresh can put another button under a held touch. Only accept
// a pointer click on the button where the press began. Keyboard and
// assistive activation have no preceding pointer event and use detail zero.
function FundingControls({ children }: { children: ReactNode }) {
  const pressed = useRef<HTMLButtonElement | null>(null);
  const buttonAt = (target: EventTarget) => target instanceof Element ? target.closest('button') : null;
  return <div className="form-stack funding"
    onPointerDownCapture={event => {
      const button = buttonAt(event.target);
      pressed.current = button?.disabled ? null : button;
    }}
    onPointerCancelCapture={() => { pressed.current = null; }}
    onClickCapture={event => {
      const button = buttonAt(event.target);
      const start = pressed.current;
      pressed.current = null;
      if (event.detail !== 0 && button && button !== start) {
        event.preventDefault();
        event.stopPropagation();
      }
    }}>{children}</div>;
}

function ArchiveTransfer({ id, unreadable, disabled, archive, children }: {
  id: string | undefined; unreadable: boolean; disabled: boolean; archive: () => void; children?: ReactNode;
}) {
  // Hide controls during a refresh. Seeing a different transfer cancels the
  // confirmation, even if the original transfer is later restored.
  const [confirmingId, setConfirmingId] = useState<string>();
  useEffect(() => {
    if (id !== undefined && confirmingId !== undefined && confirmingId !== id) setConfirmingId(undefined);
  }, [id, confirmingId]);
  if (id === undefined) return null;
  if (confirmingId !== id) return <>
    {children}
    <button className="text-button" disabled={disabled} onClick={() => setConfirmingId(id)}>Archive transfer</button>
  </>;
  return <>
    <p className="notice info">Archiving does not cancel the original transfer. It may still complete. Check your wallet before funding again. {unreadable
      ? 'The original data stays in this browser. This version cannot resume it.'
      : 'Resume this record from Fund account.'}</p>
    <div className="modal-actions">
      <button className="button secondary" disabled={disabled} onClick={() => setConfirmingId(undefined)}>Keep tracking</button>
      <button className="button primary" disabled={disabled} onClick={archive}>Confirm archive</button>
    </div>
  </>;
}

export default function FundAccount(props: FundAccountProps) {
  const { wallet, open, canClaim, show, close } = props;
  const funding = useFundingTransfer(props);
  const { route, status, pending, editable, disabled, feeMissing, archiveTarget, checkError, busy, gas } = funding;
  const transfer = status?.transfer;
  const step = status?.step;
  const done = step === 'claimed';
  const unreadable = archiveTarget !== undefined && !archiveTarget.transfer;
  const loading = !status && pending && !checkError;
  const actionError = funding.failure || props.error;

  // Agglayer may advance the cursor for the same exit during confirmation.
  // The write still compares the complete record under the storage lock.
  const archiveId = transfer && route.provider === 'agglayer' && status.sourceHash
    ? JSON.stringify([route.id, transfer.amount, status.sourceHash.toLowerCase()]) : archiveTarget?.raw;

  if (!open) {
    if (!pending) return null;
    const amount = transfer && formatUnits(BigInt(transfer.amount), route.decimals) + ' ' + route.symbol;
    const details = [amount, checkError || status?.message].filter(Boolean).join(' · ');
    const title = !transfer ? 'Saved deposit' : done ? 'Account funded' : step === 'delivered' ? 'Ready to claim' : route.chain.name + ' deposit';
    return <div className={'notice fund-summary ' + (done ? 'success' : 'info')} role="status">
      {done ? <CheckCircle2 size={18} /> : <Clock3 size={18} />}
      <strong>{title}</strong>
      {details && <span>{details}</span>}
      <button className="button secondary small notice-link" disabled={disabled} onClick={show}>View deposit</button>
    </div>;
  }

  return <Modal title="Fund account" onClose={disabled ? undefined : close}>
    <FundingControls>
      {(!pending || status) && <FundingRoutes route={route} disabled={disabled} select={pending ? undefined : funding.selectRoute} />}
      {!status && !pending && <DepositForm key={route.id} route={route} disabled={disabled} feeMissing={feeMissing} review={funding.review} />}
      {!pending && !status && funding.archived.map(item => {
        const previous = testnetRoutes.find(r => r.id === item.route);
        if (!previous) return null;
        const amount = formatUnits(BigInt(item.amount), previous.decimals);
        return <button className="button secondary" key={item.id} disabled={disabled} onClick={() => funding.restore(item)}>
          Resume {previous.chain.name} {previous.symbol} · {amount} · {providerName(previous)} · {new Date(item.time).toLocaleString()}
        </button>;
      })}
      {feeMissing && (!pending || editable) && <p className="notice info">Fund USDCx through Circle first to cover Miden claim fees.</p>}
      {loading && <p role="status">Checking your saved deposit…</p>}
      {status && <>
        <DepositTerms route={route} status={status} address={wallet.address} gas={gas?.fee} />
        <p role="status" className={done ? 'notice success' : 'notice info'}>{status.message}</p>
        {status.recoverHash && <HashRecovery route={route} disabled={disabled} recover={funding.recover} />}
        {/* A press begun before a status change must not confirm the next action or its gas fee. */}
        <DepositActions key={gas ? `gas-${step}` : step} route={route} status={status}
          editable={editable} disabled={disabled} feeMissing={feeMissing}
          gas={gas} finish={funding.finish} submit={funding.submit} requestAccess={funding.requestAccess} />
        {step === 'settled' && <p>Check the issuer and amount in Notes to claim. Closing tracking clears this deposit from this browser.</p>}
        {funding.terminal &&
          <button className="button primary" disabled={disabled} onClick={funding.finish}>{step === 'settled' ? 'Close tracking' : 'Done'}</button>}
      </>}
      {(archiveTarget !== undefined || loading) && <ArchiveTransfer id={archiveId} unreadable={unreadable}
        disabled={disabled} archive={funding.archive}>
        {status?.noteId && (step === 'delivered' || step === 'retryClaim') &&
          <button className="button primary" disabled={disabled || !canClaim} onClick={funding.reviewClaim}>
            {step === 'delivered' ? 'Review claim' : 'Review new claim'}</button>}
      </ArchiveTransfer>}
      {busy && !gas && <p role="status"><RefreshCw className="rotating" size={16} /> {busy}</p>}
      {actionError && <ErrorMessage>{actionError}</ErrorMessage>}
      {/* A lost wallet reply can outlive a separate error while checking the saved deposit. */}
      {checkError && !actionError?.includes(checkError) && <ErrorMessage>{checkError}</ErrorMessage>}
      {pending && !done && <button className="text-button" disabled={disabled} onClick={funding.check}>Check status</button>}
      <p className="muted">This browser saves your progress. Reconnect the same wallet and Miden account after a reload.</p>
    </FundingControls>
  </Modal>;
}
