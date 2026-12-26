import {
  decodeFunctionResult, erc20Abi, formatUnits, isAddressEqual, type Hex, type PublicClient, type TransactionReceipt,
} from 'viem';
import { arcRoute, ArcRequestDeclined, arcTestnet, BridgeError, embeddedId, isHash, xReserveAbi } from './arc.ts';
import { validateRecipient } from './delivery.ts';
import { dispatchPrepared } from './dispatch.ts';
import type { FundingProvider, FundingRecord, FundingServices, ProviderStatus } from './funding.ts';
import { connect, deadline, quote, verifyFee } from './cctp/circle.ts';
import { delivery, readBurn, receiptFor } from './cctp/delivery.ts';
import { callFor, cctpAbi, cctpRoutes, executor, handler, parse, sourceFor, spender, total, type Transfer } from './cctp/terms.ts';

export { cctpRoutes } from './cctp/terms.ts';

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

async function verifyTransaction(client: PublicClient, t: Transfer, action: Action, receipt: TransactionReceipt, afterBlock: string) {
  const call = callFor(t, action);
  const tx = await client.getTransaction({ hash: receipt.transactionHash });
  if (receipt.blockNumber <= BigInt(afterBlock) || tx.blockNumber !== receipt.blockNumber || tx.blockHash !== receipt.blockHash ||
      tx.hash.toLowerCase() !== receipt.transactionHash.toLowerCase() || tx.value !== call.value || tx.input.toLowerCase() !== call.data.toLowerCase() ||
      !tx.to || !receipt.to || !isAddressEqual(tx.to, call.to) || !isAddressEqual(receipt.to, call.to) ||
      !isAddressEqual(tx.from, call.from) || !isAddressEqual(receipt.from, call.from)) {
    throw new BridgeError('This transaction does not match the reviewed Circle call.');
  }
}

async function preflight(services: FundingServices, client: PublicClient, t: Transfer, signal: AbortSignal) {
  const { xReserve, midenDomain, usdc, faucetId } = arcRoute;
  const arc = await connect(services, arcTestnet, signal);
  const [registered, remote, executorPaused, handlerPaused, balance] = await Promise.all([
    arc.readContract({ address: xReserve, abi: xReserveAbi, functionName: 'isRemoteDomainRegistered', args: [midenDomain] }),
    arc.readContract({ address: xReserve, abi: xReserveAbi, functionName: 'getRemoteToken', args: [midenDomain, usdc] }),
    arc.readContract({ address: executor, abi: cctpAbi, functionName: 'paused' }),
    arc.readContract({ address: handler, abi: cctpAbi, functionName: 'paused' }),
    client.readContract({ address: sourceFor(t.route).token, abi: erc20Abi, functionName: 'balanceOf', args: [t.sender] }),
  ]);
  if (!registered || remote !== embeddedId(faucetId) || executorPaused || handlerPaused) {
    throw new BridgeError('Circle forwarding to the Miden Testnet USDCx issuer is unavailable.');
  }
  if (balance < total(t)) throw new BridgeError('You need enough USDC for the amount and the Circle fee.');
}

export function createCctpProvider(services: FundingServices = {}): FundingProvider {
  async function inspect(client: PublicClient, t: Transfer, signal: AbortSignal, recoveredHash?: Hex): Promise<ProviderStatus> {
    const { approval, deposit } = t.state;
    const pending = { transfer: t, approvalHash: approval?.hash, sourceHash: deposit?.hash, step: 'pending' as const };
    const attempt = deposit ?? approval;
    if (recoveredHash !== undefined && (!isHash(recoveredHash) || !attempt || attempt.hash)) {
      throw new BridgeError('Enter the missing transaction hash from the original wallet.');
    }
    if (attempt) {
      const action = deposit ? 'deposit' : 'approve';
      const hash = attempt.hash ?? recoveredHash;
      if (!hash) return { ...pending, recoverHash: true, message: 'Find the original transaction hash in your wallet.' };
      const receipt = await receiptFor(client, hash);
      if (!receipt) {
        if (recoveredHash) throw new BridgeError('No confirmed transaction was found for this hash yet.');
        return { ...pending, message: deposit ? 'Waiting for the Circle burn.' : 'Waiting for the USDC approval.' };
      }
      await verifyTransaction(client, t, action, receipt, attempt.afterBlock);
      const source = deposit && receipt.status === 'success' ? readBurn(receipt, t) : undefined;
      // Let the host durably save the original hash before any Circle/Miden reads.
      if (recoveredHash) return { ...pending, transfer: checkpoint(t, action, attempt.afterBlock, hash),
        ...(deposit ? { sourceHash: hash } : { approvalHash: hash }), message: 'Recovered the original transaction.' };
      if (receipt.status === 'reverted') return { ...pending, step: 'reverted',
        message: deposit ? 'The Circle burn reverted.' : 'The USDC approval reverted.' };
      if (source) return delivery(services, signal, t, source);
    }
    const [enough, until] = await Promise.all([approved(client, t), deadline(services, t, signal), verifyFee(client, t)]);
    if (performance.now() >= until) return { ...pending, step: 'expired', message: 'Review a new Circle quote before sending.' };
    if (approval && !enough) throw new BridgeError('The confirmed allowance no longer covers the amount and fee.');
    return { ...pending, step: enough ? 'deposit' : 'approve', details: details(t),
      message: enough ? 'Burn USDC and forward it through Arc to Miden.' : 'Approve the amount plus Circle’s USDC fee.' };
  }

  return {
    routes: cctpRoutes, parse,
    quote: (input, signal) => quote(services, input, signal),
    async check(saved: FundingRecord, signal, recoveredHash) {
      const t = parse(saved, saved);
      const status = await inspect(await connect(services, sourceFor(t.route).chain, signal), t, signal, recoveredHash);
      signal.throwIfAborted();
      return status;
    },
    async submit(saved, action, options) {
      const { signal } = options;
      const t = parse(saved, saved);
      if ((action !== 'approve' && action !== 'deposit') || t.state.deposit) throw new BridgeError('Check this transfer before continuing.');
      const client = await connect(services, sourceFor(t.route).chain, signal);
      const status = await inspect(client, t, signal);
      if (status.step !== action) throw new BridgeError('Review the current Circle transfer step and fee.');
      signal.throwIfAborted();
      await validateRecipient(t.recipient);
      await preflight(services, client, t, signal);
      signal.throwIfAborted();
      const call = callFor(t, action);
      const { data } = await client.call({ account: call.from, to: call.to, data: call.data, value: call.value });
      if (action === 'approve' && (!data || !decodeFunctionResult({ abi: erc20Abi, functionName: 'approve', data }))) {
        throw new BridgeError('The source chain refused the USDC approval.');
      }
      signal.throwIfAborted();
      await options.prepareWallet(t.sender, signal, call);
      signal.throwIfAborted();
      const [afterBlock, enough, until] = await Promise.all([
        client.getBlockNumber({ cacheTime: 0 }), approved(client, t), deadline(services, t, signal),
      ]);
      if (enough !== (action === 'deposit')) throw new BridgeError('The USDC allowance changed. Check this transfer again.');
      const expires = 'Circle’s quote expires too soon. Review a new quote.';
      if (performance.now() >= until) throw new BridgeError(expires);
      return dispatchPrepared<FundingRecord, typeof call>(t, call, {
        signal, save: options.save,
        send(...args) {
          if (performance.now() >= until) throw new ArcRequestDeclined(expires);
          return options.send(...args);
        },
      }, hash => checkpoint(t, action, String(afterBlock), hash));
    },
  };
}
