import {
  createPublicClient, encodeFunctionData, erc20Abi, getAddress, http, isAddress, isAddressEqual,
  parseAbi, parseEventLogs, TransactionReceiptNotFoundError, zeroAddress, type Address, type Hex,
} from 'viem';
import { sepolia } from 'viem/chains';
import { BridgeError, isHash } from './arc.ts';
import { dispatchPrepared } from './dispatch.ts';
import { validateRecipient } from './delivery.ts';
import { agglayerNetwork, midenHeight, scanAgglayer, type AgglayerExit, type AgglayerScan } from './agglayer-note.ts';
import type { FundingCall, FundingOwner, FundingProvider, FundingRecord, FundingRoute, FundingServices, ProviderStatus } from './funding.ts';

export const agglayerBridge = '0x528e26b25a34a4a5d0dbda1d57d318153d2ed582';
const abi = parseAbi([
  'function isEmergencyState() view returns (bool)',
  'function bridgeAsset(uint32,address,uint256,address,bool,bytes) payable',
  'event BridgeEvent(uint8 leafType,uint32 originNetwork,address originAddress,uint32 destinationNetwork,address destinationAddress,uint256 amount,bytes metadata,uint32 depositCount)',
]);
const common = { provider: 'agglayer', chain: sepolia, decimals: 18, destinationDecimals: 8 } as const;
export const agglayerRoutes: readonly FundingRoute[] = Object.freeze([
  Object.freeze({ ...common, id: 'agglayer:sepolia:eth:miden-testnet:v1', symbol: 'ETH', destinationSymbol: 'ETH',
    faucetId: '0x7c6d1dc7fb7045913d524bbef017f5' } as const),
  Object.freeze({ ...common, id: 'agglayer:sepolia:usdc:miden-testnet:v1', symbol: 'USDC', destinationSymbol: 'USDC',
    token: '0x2bb4ffd7e2c6d432b697554efd77fa13bdbefd69', faucetId: '0xb41aed8db850a3d140fc2079216c60' } as const),
]);
type Attempt = { action: 'reset' | 'approve' | 'deposit'; after: string; hash?: Hex; from?: number };
type Record = FundingRecord & { state: Attempt | null };

export interface AgglayerServices extends FundingServices {
  getHeight?: () => Promise<number>;
  scan?: (exit: AgglayerExit, from: number, signal: AbortSignal) => Promise<AgglayerScan>;
}

function routeFor(id: string) {
  const route = agglayerRoutes.find(item => item.id === id);
  if (!route) throw new BridgeError('Unknown Agglayer route.');
  return route;
}

function payout(value: string) {
  if (typeof value !== 'string' || !/^[1-9]\d{0,28}$/.test(value) || BigInt(value) % 10n ** 10n) {
    throw new BridgeError('Enter a positive amount with at most eight decimal places for Agglayer.');
  }
  const output = BigInt(value) / 10n ** 10n;
  if (output > (1n << 63n) - (1n << 31n)) throw new BridgeError('Amount exceeds the Miden asset limit.');
  return String(output);
}

function parse(input: unknown, owner: FundingOwner): Record {
  const { sender, recipient, route, amount, output, state } = (input ?? {}) as Record;
  const asset = routeFor(route);
  if (typeof sender !== 'string' || !isAddress(sender) || !isAddressEqual(sender, getAddress(owner.sender)) ||
      typeof recipient !== 'string' || !/^0x[0-9a-f]{30}$/.test(recipient) || owner.recipient !== recipient || payout(amount) !== output) {
    throw new BridgeError('Invalid Agglayer transfer for this wallet.');
  }
  const base = { route, sender: getAddress(sender), recipient, amount, output };
  if (state === null) return { ...base, state };
  const { action, after, hash, from } = state ?? {};
  if ((action !== 'approve' && action !== 'deposit' && action !== 'reset') || (!asset.token && action !== 'deposit') ||
      typeof after !== 'string' || !/^(0|[1-9]\d{0,18})$/.test(after) || (hash !== undefined && !isHash(hash)) ||
      (action === 'deposit' ? typeof from !== 'number' || !Number.isInteger(from) || from < 0 || from > 0xffffffff : from !== undefined)) {
    throw new BridgeError('Invalid Agglayer checkpoint.');
  }
  return { ...base, state: { action, after, ...(hash && { hash }), ...(from !== undefined && { from }) } };
}

const destination = (account: Hex): Address => `0x00000000${account.slice(2)}00`;
function build(record: Record, action: Attempt['action']): FundingCall {
  const { token } = routeFor(record.route);
  const amount = BigInt(record.amount);
  const base = { chainId: sepolia.id, from: record.sender };
  if (action !== 'deposit' && token) return { ...base, to: token, value: 0n,
    data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [agglayerBridge, action === 'reset' ? 0n : amount] }) };
  return { ...base, to: agglayerBridge, value: token ? 0n : amount,
    data: encodeFunctionData({ abi, functionName: 'bridgeAsset',
      args: [agglayerNetwork, destination(record.recipient), amount, token ?? zeroAddress, true, '0x'] }) };
}

export function createAgglayerProvider(services: AgglayerServices = {}): FundingProvider {
  const client = createPublicClient({ chain: sepolia, transport: services.transport?.(sepolia) ?? http(undefined, { retryCount: 0 }) });
  const url = services.midenRpcUrl ?? 'https://rpc.testnet.miden.io';
  const height = services.getHeight ?? (() => midenHeight(url));
  const scan = services.scan ?? ((exit, from, signal) => scanAgglayer(url, exit, from, signal));

  async function network(live: boolean) {
    if (await client.getChainId() !== sepolia.id) throw new BridgeError('Expected Ethereum Sepolia.');
    if (live && await client.readContract({ address: agglayerBridge, abi, functionName: 'isEmergencyState' })) {
      throw new BridgeError('Agglayer is paused on Sepolia.');
    }
  }

  async function nextStep(record: Record): Promise<Attempt['action']> {
    const { token } = routeFor(record.route);
    if (!token) return 'deposit';
    const allowance = await client.readContract({ address: token, abi: erc20Abi, functionName: 'allowance',
      args: [record.sender, agglayerBridge] });
    return allowance >= BigInt(record.amount) ? 'deposit' : allowance === 0n ? 'approve' : 'reset';
  }

  async function check(record: Record, signal: AbortSignal, recoveredHash?: Hex): Promise<ProviderStatus> {
    const { state, recipient, amount, sender, output } = record;
    const { token, faucetId } = routeFor(record.route);
    await network(false);
    signal.throwIfAborted();
    if (recoveredHash !== undefined && (!state || state.hash || !isHash(recoveredHash))) throw new BridgeError('Enter the missing Sepolia transaction hash.');
    const hash = state?.hash ?? recoveredHash;
    const deposit = state?.action === 'deposit';
    const waiting: ProviderStatus = { transfer: record, step: 'pending', recoverHash: !hash,
      ...(deposit ? { sourceHash: hash } : { approvalHash: hash }), message: 'Checking the original Sepolia transaction.' };
    if (state && hash) {
      const receipt = await client.getTransactionReceipt({ hash }).catch(error => {
        if (!(error instanceof TransactionReceiptNotFoundError)) throw error;
      });
      if (!receipt) {
        if (recoveredHash) throw new BridgeError('This transaction has no Sepolia receipt yet.');
        return waiting;
      }
      const tx = await client.getTransaction({ hash });
      const call = build(record, state.action);
      if (receipt.blockNumber <= BigInt(state.after) || receipt.transactionHash.toLowerCase() !== hash.toLowerCase() ||
          !receipt.to || !isAddressEqual(receipt.to, call.to) || !isAddressEqual(receipt.from, sender) ||
          tx.hash.toLowerCase() !== hash.toLowerCase() || !tx.to || !isAddressEqual(tx.to, call.to) ||
          !isAddressEqual(tx.from, sender) || tx.value !== call.value || tx.input !== call.data) {
        throw new BridgeError('The Sepolia transaction does not match the reviewed transfer.');
      }
      record = parse({ ...record, state: { ...state, hash } }, record);
      if (receipt.status === 'reverted') return { ...waiting, transfer: record, step: 'reverted', message: 'Sepolia reverted this transaction.' };
      if (receipt.status !== 'success') throw new BridgeError('Sepolia receipt status unavailable.');
      if (deposit) {
        const events = parseEventLogs({ abi, eventName: 'BridgeEvent', strict: true,
          logs: receipt.logs.filter(log => !log.removed && isAddressEqual(log.address, agglayerBridge)) });
        const event = events[0]?.args;
        if (events.length !== 1 || event.leafType !== 0 || event.originNetwork !== 0 ||
            !isAddressEqual(event.originAddress, token ?? zeroAddress) || event.destinationNetwork !== agglayerNetwork ||
            !isAddressEqual(event.destinationAddress, destination(recipient)) || event.amount !== BigInt(amount)) {
          throw new BridgeError('The Agglayer exit does not match the deposit.');
        }
        const pending = { ...waiting, transfer: record, message: 'Waiting for the exact Agglayer mint note on Miden.' };
        if (recoveredHash) return pending;
        signal.throwIfAborted();
        const result = await scan({ amount: event.amount, destination: event.destinationAddress, token: event.originAddress,
          metadata: event.metadata, count: event.depositCount, recipient, faucetId, output: BigInt(output) }, state.from!, signal);
        if (isHash(result.noteId) && result.block !== undefined && Number.isInteger(result.block) &&
            result.block >= state.from! && result.block <= 0xffffffff) {
          return { ...pending, step: 'delivered', noteId: result.noteId, block: result.block, message: 'Your Agglayer note arrived.' };
        }
        return { ...pending, transfer: parse({ ...record, state: { ...state, hash, from: result.from } }, record) };
      }
    } else if (deposit) return waiting;
    const step = await nextStep(record);
    if (state && (step === state.action || (state.action === 'approve' && step !== 'deposit'))) return { ...waiting, transfer: record };
    const message = step === 'reset' ? 'Reset the existing Sepolia allowance before approving the exact amount.'
      : step === 'approve' ? 'Approve only this deposit amount for Agglayer.' : 'Confirm the deposit on Ethereum Sepolia.';
    return { transfer: record, step, message, approvalHash: hash };
  }

  return {
    routes: agglayerRoutes, parse,
    async quote(input, signal) {
      signal.throwIfAborted();
      if (typeof input.amount !== 'bigint') throw new BridgeError('Use integer source units.');
      const amount = String(input.amount);
      const record = parse({ ...input, amount, output: payout(amount), state: null }, input);
      await validateRecipient(record.recipient);
      await network(true);
      signal.throwIfAborted();
      return record;
    },
    async check(input, signal, recoveredHash) {
      signal.throwIfAborted();
      const status = await check(parse(input, input), signal, recoveredHash);
      signal.throwIfAborted();
      return status;
    },
    async submit(input, action, options) {
      const { signal } = options;
      signal.throwIfAborted();
      const record = parse(input, input);
      if ((action !== 'deposit' && action !== 'approve' && action !== 'reset') ||
          (await check(record, signal)).step !== action) throw new BridgeError('Review the current Agglayer step.');
      const { token } = routeFor(record.route);
      await validateRecipient(record.recipient);
      await network(true);
      const amount = BigInt(record.amount);
      if (token && await client.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [record.sender] }) < amount) {
        throw new BridgeError('Insufficient Sepolia USDC.');
      }
      const call = Object.freeze(build(record, action));
      signal.throwIfAborted();
      await options.prepareWallet(record.sender, signal, call);
      signal.throwIfAborted();
      const from = action === 'deposit' ? await height() : undefined;
      const after = String(await client.getBlockNumber({ cacheTime: 0 }));
      const { data } = await client.call({ account: call.from, to: call.to, data: call.data, value: call.value });
      if (action !== 'deposit' && data && data !== '0x' && BigInt(data) !== 1n) throw new BridgeError('USDC refused the approval.');
      if (await nextStep(record) !== action) throw new BridgeError('The allowance changed. Check this transfer again.');
      const gas = await client.estimateGas({ account: call.from, to: call.to, data: call.data, value: call.value });
      const price = await client.getGasPrice();
      if (await client.getBalance({ address: call.from }) < call.value + gas * price) throw new BridgeError('Leave enough Sepolia ETH for gas.');
      return dispatchPrepared<FundingRecord, FundingCall>(record, call, options, hash =>
        parse({ ...record, state: { action, after, hash, from } }, record));
    },
  };
}
