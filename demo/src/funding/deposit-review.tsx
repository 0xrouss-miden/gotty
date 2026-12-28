import { useRef, useState, type ReactNode } from 'react';
import { ArrowDownToLine, ArrowRight, ExternalLink } from 'lucide-react';
import { directArc, testnetRoutes, type FundingAction, type FundingRoute } from '@gotty/bridge';
import { formatEther, formatUnits } from 'viem';
import { explorerUrl } from '../config.ts';
import type { FundingStatus } from './transfer-recovery.ts';
import type { GasReview } from './use-funding-transfer.ts';

const actions: Record<FundingAction, [string, string]> = {
  resumeRecovery: ['I confirmed cancellation', ''],
  disable: ['Cancel empty withdrawal', 'Sign cancellation'],
  approve: ['Approve', 'Sign approval'],
  reset: ['Reset allowance', 'Sign reset'],
  deposit: ['Deposit', 'Sign deposit'],
  allocate: ['Submit to Epoch', ''],
  recover: ['Start withdrawal delay', 'Sign recovery'],
  withdraw: ['Withdraw to wallet', 'Sign withdrawal'],
};

export function providerName(route: FundingRoute) {
  if (route.provider === 'agglayer') return 'Agglayer';
  if (route.provider === 'epoch') return 'Epoch';
  return route.id === directArc.id ? 'Circle xReserve' : 'Circle CCTP';
}

export function FundingRoutes({ route, select, disabled }: { route: FundingRoute; select?: (id: string) => void; disabled: boolean }) {
  return <>
    {select && <label>Funding route
      <select value={route.id} onChange={event => select(event.target.value)} disabled={disabled}>
        {testnetRoutes.map(item => <option value={item.id} key={item.id}>
          {providerName(item)} · {item.chain.name} · {item.symbol}
        </option>)}
      </select>
    </label>}
    <div className="fund-route">
      <div><small>{route.chain.name}</small><strong>{route.symbol}</strong></div>
      <ArrowRight size={20} />
      <div><small>Miden Testnet</small><strong>{route.destinationSymbol}</strong></div>
    </div>
  </>;
}

export function DepositTerms({ route, status, address, gas }: {
  route: FundingRoute; status: FundingStatus; address: string; gas?: bigint;
}) {
  const { sender, amount, output } = status.transfer;
  const { chain } = route;
  const source = chain.blockExplorers?.default.url;
  const network = route.id === directArc.id ? 'Arc' : chain.name;
  return <>
    <dl className="review-details">
      <div><dt>Provider</dt><dd>{providerName(route)}</dd></div>
      <div><dt>Deposit</dt><dd>{formatUnits(BigInt(amount), route.decimals)} {route.symbol}</dd></div>
      <div><dt>{route.provider === 'epoch' ? 'Minimum payout' : 'Public note'}</dt>
        <dd>{formatUnits(BigInt(output), route.destinationDecimals)} {route.destinationSymbol}</dd></div>
      {route.token && <div className="long-detail"><dt>Source token</dt><dd><code>{route.token}</code></dd></div>}
      {status.details?.map(({ label, value }) =>
        <div className={value.length > 30 ? 'long-detail' : ''} key={label}><dt>{label}</dt>
          <dd>{value.startsWith('0x') ? <code>{value}</code> : value}</dd></div>)}
      <div><dt>{gas !== undefined ? 'Maximum ' + network + ' gas' : network + ' gas'}</dt>
        <dd>{gas !== undefined ? formatEther(gas) : 'Extra, in'} {chain.nativeCurrency.symbol}</dd></div>
      {gas !== undefined && [84532, 421614].includes(chain.id) && <div className="long-detail">
        <dt>Network fees</dt><dd>Additional L1 data fees may apply.</dd></div>}
      <div className="long-detail"><dt>From {network}</dt><dd><code>{sender}</code></dd></div>
      <div className="long-detail"><dt>To Miden</dt><dd><code>{address}</code></dd></div>
      <div className="long-detail"><dt>Miden issuer</dt><dd><code>{route.faucetId}</code></dd></div>
      {status.noteId && <div className="long-detail"><dt>Note ID</dt><dd><code>{status.noteId}</code></dd></div>}
      {status.block !== undefined && <div><dt>Note delivered</dt><dd>Block {status.block}</dd></div>}
      {status.receipt && <div><dt>Claim confirmed</dt><dd>
        <a href={explorerUrl + '/tx/' + status.receipt.txId} target="_blank" rel="noreferrer">Block {status.receipt.block} <ExternalLink size={14} /></a>
      </dd></div>}
    </dl>
    {(status.approvalHash || status.sourceHash || status.midenTxId) && <div className="form-links">
      {source && status.approvalHash && <a target="_blank" rel="noreferrer" href={source + '/tx/' + status.approvalHash.toLowerCase()}>View approval <ExternalLink size={14} /></a>}
      {source && status.sourceHash && <a target="_blank" rel="noreferrer" href={source + '/tx/' + status.sourceHash.toLowerCase()}>View deposit <ExternalLink size={14} /></a>}
      {status.midenTxId && <a target="_blank" rel="noreferrer" href={explorerUrl + '/tx/' + status.midenTxId}>View Miden transaction <ExternalLink size={14} /></a>}
    </div>}
  </>;
}

export function DepositForm({ route, disabled, feeMissing, review }: {
  route: FundingRoute; disabled: boolean; feeMissing: boolean; review: (amount: string) => void;
}) {
  const [amount, setAmount] = useState('');
  const arc = route.id === directArc.id;
  return <form className="form-stack" onSubmit={event => { event.preventDefault(); review(amount); }}>
    <label>Amount ({route.symbol})<input autoFocus inputMode="decimal" autoComplete="off" placeholder="0.00"
      value={amount} onChange={event => setAmount(event.target.value)} required disabled={disabled} /></label>
    <p>{arc ? 'Circle xReserve creates a public note. Leave some USDC for Arc gas.' :
      route.provider === 'xreserve' ? 'Circle forwards USDC via Arc. You’ll review the forwarding fee before signing.' :
      route.provider === 'epoch' ? 'Epoch locks your tokens on Sepolia. Submit to the solver after the deposit confirms.' :
      'Agglayer creates a public note. Use up to eight decimal places.'}
      {!arc && ' Leave some ETH for gas.'} You’ll review the Miden fee when you claim.</p>
    <button className="button primary" disabled={disabled || feeMissing}><ArrowDownToLine size={17} /> Review deposit</button>
  </form>;
}

export function HashRecovery({ route, disabled, recover }: {
  route: FundingRoute; disabled: boolean; recover: (hash: string) => void;
}) {
  const [hash, setHash] = useState('');
  return <>
    <p className="muted">If your wallet sped up the transaction, enter the confirmed replacement hash.</p>
    <label>Original {route.id === directArc.id ? 'Arc' : route.chain.name} transaction hash
      <input value={hash} placeholder="0x…" disabled={disabled} onChange={event => setHash(event.target.value.trim())} />
    </label>
    <button className="button secondary" disabled={disabled || !hash} onClick={() => recover(hash)}>Recover from hash</button>
  </>;
}

function isAction(step: FundingStatus['step']): step is FundingAction {
  return Object.hasOwn(actions, step);
}

// A touch that began on an expired action can click its replacement. Require
// the press on this button, except for keyboard and assistive activation.
function ActionButton({ children, disabled, confirm }: {
  children: ReactNode; disabled?: boolean; confirm: () => void;
}) {
  const pressed = useRef(false);
  return <button className="button primary" disabled={disabled}
    onPointerDown={() => { pressed.current = !disabled; }}
    onPointerCancel={() => { pressed.current = false; }}
    onClick={event => {
      const activate = event.detail === 0 || pressed.current;
      pressed.current = false;
      if (activate) confirm();
    }}>{children}</button>;
}

export function DepositActions({ route, status, editable, disabled, feeMissing, gas, finish, submit, requestAccess }: {
  route: FundingRoute; status: FundingStatus; editable: boolean; disabled: boolean; feeMissing: boolean; gas?: GasReview;
  finish: () => void; submit: (action: FundingAction) => void; requestAccess?: () => void;
}) {
  const { step } = status;
  const action = isAction(step) ? step : undefined;
  if (gas && action) return <div className="modal-actions">
    <button className="button secondary" onClick={() => gas.finish(false)}>Cancel</button>
    <ActionButton confirm={() => gas.finish(true)}>{actions[action][1]}</ActionButton>
  </div>;
  if (!editable && !action) return null;
  return <>
    {editable && route.token && step !== 'approve' && <p className="muted">Editing leaves any existing token allowance in place.</p>}
    <div className="modal-actions">
      {editable && <button className="button secondary" disabled={disabled} onClick={finish}>
        {step === 'expired' ? 'New quote' : 'Edit amount'}</button>}
      {action && <ActionButton disabled={disabled || (editable && feeMissing)} confirm={() => submit(action)}>
        {actions[action][0]}{(action === 'approve' || action === 'deposit') && ' ' + route.symbol}</ActionButton>}
    </div>
    {action && requestAccess && <button className="button secondary" disabled={disabled} onClick={requestAccess}>Review wallet access</button>}
  </>;
}
