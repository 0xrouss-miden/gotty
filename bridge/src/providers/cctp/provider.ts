import {
  decodeFunctionResult, erc20Abi, formatUnits, type Hex, type PublicClient,
} from 'viem';
import { arcTestnet } from '../../chains.ts';
import { verifyArcIssuer } from '../arc/issuer.ts';
import { WalletRequestDeclinedError, BridgeError } from '../../core/errors.ts';
import { isHash } from '../../core/validation.ts';
import { validateRecipient } from '../../miden/note-inclusion.ts';
import { sourceReceipt } from '../../core/source-receipt.ts';
import { captureSubmission, dispatchPrepared } from '../../core/dispatch.ts';
import { captureServices } from '../../core/services.ts';
import type { FundingProvider, FundingRecord, FundingServices, ProviderStatus } from '../../core/types.ts';
import { activeSourceBlock, connect, deadline, quote, verifyFee } from './circle.ts';
import { delivery, readBurn } from './delivery.ts';
import { callFor, cctpAbi, cctpRoutes, executor, handler, parse, sourceFor, spender, total, type Transfer } from './terms.ts';

export { cctpRoutes } from './terms.ts';

type Action = 'approve' | 'deposit';

function details(t: Transfer) {
  const { fee, expiry } = t.state;
  const expires = expiry.mode === 'TIMESTAMP' ? new Date(expiry.expiresAt * 1000).toISOString() : 'Source block ' + expiry.expiresAtBlock;
  return [
    { label: 'Circle fee', value: formatUnits(BigInt(fee), 6) + ' USDC' },
    { label: 'Total before gas', value: formatUnits(total(t), 6) + ' USDC' },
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
  async function inspect(client: PublicClient, t: Transfer, signal: AbortSignal, recoveredHash?: Hex): Promise<ProviderStatus> {
    const { approval, deposit } = t.state;
    const pending = { transfer: t, approvalHash: approval?.hash, sourceHash: deposit?.hash, step: 'pending' as const };
    const attempt = deposit ?? approval;
    if (recoveredHash !== undefined && (!isHash(recoveredHash) || !attempt)) {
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
    const [enough, until, block] = await Promise.all([
      approved(client, t), deadline(services, t, signal), activeSourceBlock(client, t), verifyFee(client, t),
    ]);
    if (block === undefined || performance.now() >= until) {
      return { ...pending, step: 'expired', message: 'Review a new Circle quote before sending.' };
    }
    if (approval && !enough) return { ...pending, step: 'expired', message: 'The allowance is too low. Review the amount and fee again.' };
    return { ...pending, step: enough ? 'deposit' : 'approve', details: details(t),
      message: enough ? 'Burn USDC and forward it through Arc to Miden.' : 'Approve the amount plus Circle’s USDC fee.' };
  }

  return {
    routes: cctpRoutes, parse,
    evidence(saved) {
      const { approval, deposit, fee } = parse(saved, saved).state;
      return { depositAttempted: !!deposit, sourceHash: deposit?.hash, approvalHash: approval?.hash, forwardingFee: fee };
    },
    quote: (input, signal) => quote(services, input, signal),
    async check(saved: FundingRecord, signal, recoveredHash) {
      const t = parse(saved, saved);
      const status = await inspect(await connect(services, sourceFor(t.route).chain, signal), t, signal, recoveredHash);
      signal.throwIfAborted();
      return status;
    },
    async submit(saved, action, options) {
      const { signal, prepareWallet, save, send } = captureSubmission(options);
      const t = parse(saved, saved);
      if ((action !== 'approve' && action !== 'deposit') || t.state.deposit) throw new BridgeError('Check this transfer before continuing.');
      const client = await connect(services, sourceFor(t.route).chain, signal);
      const status = await inspect(client, t, signal);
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
      signal.throwIfAborted();
      await prepareWallet(t.sender, signal, call);
      signal.throwIfAborted();
      const expired = () => new WalletRequestDeclinedError('Circle’s quote expires too soon. Review a new quote.');
      let until = Infinity;
      const checkSource = async () => {
        const [chain, destination, enough, block, validatedUntil] = await Promise.all([
          client.getChainId(), arc.getChainId(), approved(client, t), activeSourceBlock(client, t),
          deadline(services, t, signal), preflight(arc, client, t), verifyFee(client, t),
        ]);
        // A new block can shorten Iris's estimate while storage is pending.
        // Never extend the window already offered to the wallet.
        until = Math.min(until, validatedUntil);
        if (chain !== call.chainId || destination !== arcTestnet.id) throw new BridgeError('Check the Circle Testnet networks.');
        if (enough !== (action === 'deposit')) throw new BridgeError('The USDC allowance changed. Check this transfer again.');
        if (block === undefined) throw expired();
        return block;
      };
      const afterBlock = await checkSource();
      return dispatchPrepared<FundingRecord, typeof call>(t, call, {
        signal, save, send,
        async recheck() { await checkSource(); },
        checkDeadline() { if (performance.now() >= until) throw expired(); },
      }, hash => checkpoint(t, action, String(afterBlock), hash));
    },
  };
}
