import { ArrowRight, ExternalLink } from 'lucide-react';
import { BridgeError, directArc, testnetRoutes, type FundingAction, type FundingRoute } from '@gotty/bridge';
import { formatEther, formatUnits, parseUnits } from 'viem';
import { explorerUrl } from '../config.ts';
import type { FundingStatus } from './track.ts';

export const actions: Record<FundingAction, [string, string]> = {
  resumeRecovery: ['I confirmed cancellation', ''],
  disable: ['Cancel empty withdrawal', 'Sign cancellation'],
  approve: ['Approve', 'Sign approval'],
  reset: ['Reset allowance', 'Sign reset'],
  deposit: ['Deposit', 'Sign deposit'],
  allocate: ['Submit to Epoch', ''],
  recover: ['Start withdrawal delay', 'Sign recovery'],
  withdraw: ['Withdraw to wallet', 'Sign withdrawal'],
};

export function sourceAmount(input: string, route: FundingRoute) {
  const decimals = route.provider === 'agglayer' ? route.destinationDecimals : route.decimals;
  const value = input.trim();
  if (!/^\d{1,78}(\.\d+)?$/.test(value) || (value.split('.')[1]?.length ?? 0) > decimals) {
    throw new BridgeError(`Enter an amount with at most ${decimals} decimal places.`);
  }
  const amount = parseUnits(value, route.decimals);
  if (!amount) throw new BridgeError('Enter an amount greater than zero.');
  return amount;
}

function providerName(route: FundingRoute) {
  if (route.provider === 'agglayer') return 'Agglayer';
  if (route.provider === 'epoch') return 'Epoch';
  return route.id === directArc.id ? 'Circle xReserve' : 'Circle CCTP';
}

export function Routes({ route, select, disabled }: { route: FundingRoute; select?: (id: string) => void; disabled: boolean }) {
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

export function Terms({ route, status, address, gas }: {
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
      {route.provider !== 'xreserve' && <div className="long-detail"><dt>Miden issuer</dt><dd><code>{route.faucetId}</code></dd></div>}
      {status.noteId && <div className="long-detail"><dt>Note ID</dt><dd><code>{status.noteId}</code></dd></div>}
      {status.block !== undefined && <div><dt>Note delivered</dt><dd>Block {status.block}</dd></div>}
      {status.receipt && <div><dt>Claim confirmed</dt><dd>
        <a href={explorerUrl + '/tx/' + status.receipt.txId} target="_blank" rel="noreferrer">Block {status.receipt.block} <ExternalLink size={14} /></a>
      </dd></div>}
    </dl>
    {(status.approvalHash || status.sourceHash || status.midenTxId) && <div className="form-links">
      {source && status.approvalHash && <a target="_blank" rel="noreferrer" href={source + '/tx/' + status.approvalHash}>View approval <ExternalLink size={14} /></a>}
      {source && status.sourceHash && <a target="_blank" rel="noreferrer" href={source + '/tx/' + status.sourceHash}>View deposit <ExternalLink size={14} /></a>}
      {status.midenTxId && <a target="_blank" rel="noreferrer" href={explorerUrl + '/tx/' + status.midenTxId}>View Miden transaction <ExternalLink size={14} /></a>}
    </div>}
  </>;
}
