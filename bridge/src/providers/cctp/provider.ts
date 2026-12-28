import {
  decodeFunctionResult, erc20Abi, formatUnits, type Hex, type PublicClient,
} from 'viem';
import { arcTestnet } from '../../chains.ts';
import { Deadline } from '../../core/deadline.ts';
import { verifyArcIssuer } from '../arc/issuer.ts';
import { WalletRequestDeclinedError, BridgeError } from '../../core/errors.ts';
import { isTransactionHash } from '../../core/validation.ts';
import { validateRecipient } from '../../miden/recipient.ts';
import { sourceReceipt, transferHashes } from '../../core/source-receipt.ts';
import { captureSubmission, dispatchPrepared } from '../../core/dispatch.ts';
import { captureServices } from '../../core/services.ts';
import type { FundingProvider, FundingRecord, FundingServices, ProviderStatus } from '../../core/types.ts';
import { connect, quote, validateQuote, verifyFee } from './circle.ts';
import { delivery, readBurn } from './delivery.ts';
import { callFor, cctpAbi, cctpRoutes, executor, handler, parse, sourceFor, spender, total, type Transfer } from './terms.ts';

export { cctpRoutes } from './terms.ts';

type Action = 'approve' | 'deposit';

function costs(t: Transfer) {
  return [
    { label: 'Circle fee', value: formatUnits(BigInt(t.state.fee), 6) + ' USDC' },
    { label: 'Total before gas', value: formatUnits(total(t), 6) + ' USDC' },
  ];
}

function reviewDetails(t: Transfer) {
  const { expiry } = t.state;
  const expires = expiry.mode === 'TIMESTAMP' ? new Date(expiry.expiresAt * 1000).toISOString() : 'Source block ' + expiry.expiresAtBlock;
  return [
    ...costs(t),
    { label: 'Quote expires', value: expires },
    { label: 'Spender', value: spender },
  ];
}

function checkpoint(t: Transfer, action: Action, afterBlock: string, hash?: Hex) {
  const key = action === 'approve' ? 'approval' : 'deposit';
  return parse({ ...t, state: { ...t.state, [key]: { afterBlock, ...(hash && { hash }) } } }, t);
}

async function approved(client: PublicClient, t: Transfer) {
  const allowance = await client.readContract({ address: sourceFor(t.route).token, abi: erc20Abi,
    functionName: 'allowance', args: [t.sender, spender] });
  return allowance >= total(t);
}

async function preflight(arc: PublicClient, client: PublicClient, t: Transfer) {
  const [executorPaused, handlerPaused, balance] = await Promise.all([
    arc.readContract({ address: executor, abi: cctpAbi, functionName: 'paused' }),
    arc.readContract({ address: handler, abi: cctpAbi, functionName: 'paused' }),
    client.readContract({ address: sourceFor(t.route).token, abi: erc20Abi, functionName: 'balanceOf', args: [t.sender] }),
    verifyArcIssuer(arc),
  ]);
  if (executorPaused || handlerPaused) throw new BridgeError('Circle forwarding through Arc is paused.');
  if (balance < total(t)) throw new BridgeError('You need enough USDC for the amount and the Circle fee.');
}

export function createCctpProvider(host: FundingServices = {}): FundingProvider {
  const services = captureServices(host);
  async function inspect(client: PublicClient, t: Transfer, signal: AbortSignal, deadline: Deadline,
    recoveredHash?: Hex): Promise<ProviderStatus> {
    const { approval, deposit } = t.state;
    const pending = { transfer: t, ...transferHashes(deposit?.hash, approval?.hash), step: 'pending' as const };
    const attempt = deposit ?? approval;
    if (recoveredHash !== undefined && (!isTransactionHash(recoveredHash) || !attempt)) {
      throw new BridgeError('Enter the missing transaction hash from the original wallet.');
    }
    if (attempt) {
      const action = deposit ? 'deposit' : 'approve';
      const receipt = await sourceReceipt(client, 'Circle', callFor(t, action), BigInt(attempt.afterBlock), attempt.hash, recoveredHash);
      if (!receipt) return { ...pending, recoverHash: true,
        message: deposit ? 'Waiting for the Circle burn.' : 'Waiting for the USDC approval.' };
      const hash = receipt.transactionHash;
      const source = deposit && receipt.status === 'success' ? readBurn(receipt, t) : undefined;
      // Let the host durably save the original hash before any Circle/Miden reads.
      if (recoveredHash) return { ...pending, transfer: checkpoint(t, action, attempt.afterBlock, hash),
        ...(deposit ? { sourceHash: hash } : { approvalHash: hash }), message: 'Recovered the original transaction.' };
      if (receipt.status === 'reverted') return { ...pending, step: 'reverted',
        message: deposit ? 'The Circle burn reverted.' : 'The USDC approval reverted.' };
      if (source) return delivery(services, signal, t, source);
    }
    const [enough] = await Promise.all([
      approved(client, t), validateQuote(client, services, t, signal, deadline), verifyFee(client, t),
    ]);
    if (deadline.expired) {
      return { ...pending, step: 'expired', message: 'Review a new Circle quote before sending.' };
    }
    if (approval && !enough) return { ...pending, step: 'expired', message: 'The allowance is too low. Review the amount and fee again.' };
    return { ...pending, step: enough ? 'deposit' : 'approve', details: reviewDetails(t),
      message: enough ? 'Burn USDC and forward it through Arc to Miden.' : 'Approve the amount plus Circle’s USDC fee.' };
  }

  return {
    routes: cctpRoutes, parse,
    evidence(saved) {
      const t = parse(saved, saved);
      const { approval, deposit, fee } = t.state;
      return { depositAttempted: !!deposit, ...transferHashes(deposit?.hash, approval?.hash),
        forwardingFee: fee, details: costs(t) };
    },
    quote: (input, signal) => quote(services, input, signal),
    async check(saved: FundingRecord, signal, recoveredHash) {
      const t = parse(saved, saved);
      const client = await connect(services, sourceFor(t.route).chain, signal);
      const status = await inspect(client, t, signal, new Deadline(), recoveredHash);
      signal.throwIfAborted();
      return status.details ? status : { ...status, details: costs(t) };
    },
    async submit(saved, action, options) {
      const { signal, prepareWallet, save, send } = captureSubmission(options);
      const t = parse(saved, saved);
      if ((action !== 'approve' && action !== 'deposit') || t.state.deposit) throw new BridgeError('Check this transfer before continuing.');
      const client = await connect(services, sourceFor(t.route).chain, signal);
      const deadline = new Deadline();
      const status = await inspect(client, t, signal, deadline);
      if (status.step !== action) throw new BridgeError('Review the current Circle transfer step and fee.');
      signal.throwIfAborted();
      await validateRecipient(t.recipient);
      const arc = await connect(services, arcTestnet, signal);
      await preflight(arc, client, t);
      signal.throwIfAborted();
      const call = callFor(t, action);
      const { data } = await client.call({ account: call.from, to: call.to, data: call.data, value: call.value });
      if (action === 'approve' && (!data || !decodeFunctionResult({ abi: erc20Abi, functionName: 'approve', data }))) {
        throw new BridgeError('The source chain refused the USDC approval.');
      }
      function checkDeadline() {
        if (deadline.expired) throw new WalletRequestDeclinedError('Circle’s quote expires too soon. Review a new quote.');
      }
      signal.throwIfAborted();
      checkDeadline();
      await prepareWallet(t.sender, signal, call, checkDeadline);
      signal.throwIfAborted();
      checkDeadline();
      const checkSource = async () => {
        const [chain, destination, enough, block] = await Promise.all([
          client.getChainId(), arc.getChainId(), approved(client, t), validateQuote(client, services, t, signal, deadline),
          preflight(arc, client, t), verifyFee(client, t),
        ]);
        if (chain !== call.chainId || destination !== arcTestnet.id) throw new BridgeError('Check the Circle Testnet networks.');
        if (enough !== (action === 'deposit')) throw new BridgeError('The USDC allowance changed. Check this transfer again.');
        return block;
      };
      const afterBlock = await checkSource();
      return dispatchPrepared<FundingRecord, typeof call>(t, call, {
        signal, save, send, checkDeadline,
        async recheck() { await checkSource(); },
      }, hash => checkpoint(t, action, String(afterBlock), hash));
    },
  };
}
