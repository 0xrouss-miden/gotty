import {
  createPublicClient, encodeFunctionData, erc20Abi, getAddress, http, isAddress, isAddressEqual,
  parseAbi, parseEventLogs, zeroAddress, type Address, type Hex,
} from 'viem';
import { agglayerRoutes } from '../../catalog.ts';
import { sepolia } from '../../chains.ts';
import { BridgeError } from '../../core/errors.ts';
import { isHash, isMidenBlock, isTransactionHash, maxMidenAmount } from '../../core/validation.ts';
import { logsAt, sourceReceipt, transferHashes } from '../../core/source-receipt.ts';
import { captureSubmission, dispatchPrepared } from '../../core/dispatch.ts';
import { validateRecipient } from '../../miden/recipient.ts';
import { agglayerNetwork, midenHeight, scanAgglayer } from './mint-scan.ts';
import { captureAgglayerServices, type AgglayerServices } from './services.ts';
import type { FundingCall, FundingOwner, FundingProvider, FundingRecord, ProviderStatus } from '../../core/types.ts';

export { agglayerRoutes };
export type { AgglayerExit, AgglayerScan, AgglayerServices } from './services.ts';
export const agglayerBridge = '0x528e26b25a34a4a5d0dbda1d57d318153d2ed582';
const abi = parseAbi([
  'function isEmergencyState() view returns (bool)',
  'function bridgeAsset(uint32,address,uint256,address,bool,bytes) payable',
  'event BridgeEvent(uint8 leafType,uint32 originNetwork,address originAddress,uint32 destinationNetwork,address destinationAddress,uint256 amount,bytes metadata,uint32 depositCount)',
]);
type Attempt = Readonly<{ after: string; hash?: Hex } & (
  | { action: 'reset' | 'approve'; from?: never; approvalHash?: never }
  | { action: 'deposit'; from: number; approvalHash?: Hex }
)>;
type AgglayerRecord = FundingRecord & { state: Attempt | null };

function hashes(state: Attempt | null) {
  return state?.action === 'deposit' ? transferHashes(state.hash, state.approvalHash) : transferHashes(undefined, state?.hash);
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
  if (output > maxMidenAmount) throw new BridgeError('Amount exceeds the Miden asset limit.');
  return String(output);
}

function readAttempt(value: unknown, token?: Address): Attempt | null {
  if (value === null) return null;
  const { action, after, hash, from, approvalHash } = (value ?? {}) as Partial<Attempt>;
  const invalid = () => new BridgeError('Invalid Agglayer checkpoint.');
  if (typeof after !== 'string' || !/^(0|[1-9]\d{0,18})$/.test(after) || (hash !== undefined && !isHash(hash))) throw invalid();
  const checkpoint = { after, ...(isTransactionHash(hash) && { hash }) };
  if (action === 'deposit') {
    if (!isMidenBlock(from) || (approvalHash !== undefined && (!token || !isHash(approvalHash)))) throw invalid();
    return Object.freeze({ action, ...checkpoint, from, ...(isTransactionHash(approvalHash) && { approvalHash }) });
  }
  if (!token || (action !== 'approve' && action !== 'reset') || from !== undefined || approvalHash !== undefined) throw invalid();
  return Object.freeze({ action, ...checkpoint });
}

function parse(input: unknown, owner: FundingOwner): AgglayerRecord {
  const { sender, recipient, route, amount, output, state } = (input ?? {}) as AgglayerRecord;
  const asset = routeFor(route);
  if (typeof sender !== 'string' || !isAddress(sender) || !isAddress(owner.sender) || !isAddressEqual(sender, owner.sender) ||
      typeof recipient !== 'string' || !/^0x[0-9a-f]{30}$/.test(recipient) || owner.recipient !== recipient || payout(amount) !== output) {
    throw new BridgeError('Invalid Agglayer transfer for this wallet.');
  }
  return Object.freeze({ route, sender: getAddress(sender), recipient, amount, output, state: readAttempt(state, asset.token) });
}

const destination = (account: Hex): Address => `0x00000000${account.slice(2)}00`;
function build(record: AgglayerRecord, action: Attempt['action']): FundingCall {
  const { token } = routeFor(record.route);
  const amount = BigInt(record.amount);
  const base = { chainId: sepolia.id, from: record.sender };
  if (action !== 'deposit' && token) return { ...base, to: token, value: 0n,
    data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [agglayerBridge, action === 'reset' ? 0n : amount] }) };
  return { ...base, to: agglayerBridge, value: token ? 0n : amount,
    data: encodeFunctionData({ abi, functionName: 'bridgeAsset',
      args: [agglayerNetwork, destination(record.recipient), amount, token ?? zeroAddress, true, '0x'] }) };
}

export function createAgglayerProvider(host: AgglayerServices = {}): FundingProvider {
  const services = captureAgglayerServices(host);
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

  async function nextStep(record: AgglayerRecord): Promise<Attempt['action']> {
    const { token } = routeFor(record.route);
    if (!token) return 'deposit';
    const allowance = await client.readContract({ address: token, abi: erc20Abi, functionName: 'allowance',
      args: [record.sender, agglayerBridge] });
    return allowance >= BigInt(record.amount) ? 'deposit' : allowance === 0n ? 'approve' : 'reset';
  }

  async function requireTokenBalance(record: AgglayerRecord) {
    const { token } = routeFor(record.route);
    if (token && await client.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf',
      args: [record.sender] }) < BigInt(record.amount)) throw new BridgeError('Insufficient Sepolia USDC.');
  }

  async function check(record: AgglayerRecord, signal: AbortSignal, recoveredHash?: Hex): Promise<ProviderStatus> {
    const { state, recipient, amount, output } = record;
    const { token, faucetId } = routeFor(record.route);
    await network(false);
    signal.throwIfAborted();
    if (recoveredHash !== undefined && (!state || !isTransactionHash(recoveredHash))) throw new BridgeError('Enter the missing Sepolia transaction hash.');
    const hash = state?.hash ?? recoveredHash;
    const deposit = state?.action === 'deposit';
    let waiting: ProviderStatus = { transfer: record, step: 'pending', recoverHash: !hash,
      ...hashes(state),
      message: 'Checking the original Sepolia transaction.' };
    if (state && hash) {
      const receipt = await sourceReceipt(client, 'Agglayer', build(record, state.action), BigInt(state.after), state.hash, recoveredHash);
      if (!receipt) return { ...waiting, recoverHash: true };
      // Only a verified recovery changes the saved hash. RPCs can return
      // the same transaction with different casing on each read.
      if (recoveredHash) {
        record = parse({ ...record, state: { ...state, hash: receipt.transactionHash } }, record);
        waiting = { ...waiting, transfer: record, ...hashes(record.state) };
      }
      if (receipt.status === 'reverted') return { ...waiting, step: 'reverted', message: 'Sepolia reverted this transaction.' };
      if (deposit) {
        const events = parseEventLogs({ abi, eventName: 'BridgeEvent', strict: true,
          logs: logsAt(receipt, agglayerBridge) });
        const event = events[0]?.args;
        if (events.length !== 1 || event.leafType !== 0 || event.originNetwork !== 0 ||
            !isAddressEqual(event.originAddress, token ?? zeroAddress) || event.destinationNetwork !== agglayerNetwork ||
            !isAddressEqual(event.destinationAddress, destination(recipient)) || event.amount !== BigInt(amount)) {
          throw new BridgeError('The Agglayer exit does not match the deposit.');
        }
        const pending = { ...waiting, message: 'Waiting for the exact Agglayer mint note on Miden.' };
        if (recoveredHash) return pending;
        signal.throwIfAborted();
        const { from, noteId, block } = await scan({ amount: event.amount, destination: event.destinationAddress, token: event.originAddress,
          metadata: event.metadata, count: event.depositCount, recipient, faucetId, output: BigInt(output) }, state.from, signal);
        // A cached reply must not rewind the next scan. Incomplete mint
        // evidence cannot establish that the intervening blocks were empty.
        if (!isMidenBlock(from)) throw new BridgeError('Invalid Agglayer scan cursor.');
        if (from < state.from) return pending;
        if (noteId !== undefined || block !== undefined) {
          if (!isHash(noteId) || !isMidenBlock(block) || block < state.from) return pending;
          return { ...pending, step: 'delivered', noteId, block, message: 'Your Agglayer note arrived.' };
        }
        return { ...pending, transfer: parse({ ...record, state: { ...state, from } }, record) };
      } else if (recoveredHash) {
        // Check the allowance on the next read, after the host saves the hash.
        return { ...waiting, message: 'Sepolia confirmed the transaction. Checking the token allowance.' };
      }
    } else if (deposit) return waiting;
    const step = await nextStep(record);
    if (state && (step === state.action || (state.action === 'approve' && step !== 'deposit'))) {
      if (hash) return { ...waiting, step: 'expired', message: 'The allowance is too low. Review the amount again.' };
      return waiting;
    }
    const message = step === 'reset' ? 'Reset the existing Sepolia allowance before approving the exact amount.'
      : step === 'approve' ? 'Approve only this deposit amount for Agglayer.' : 'Confirm the deposit on Ethereum Sepolia.';
    return { transfer: record, step, message, ...hashes(record.state),
      details: [{ label: 'Agglayer bridge', value: agglayerBridge }] };
  }

  return {
    routes: agglayerRoutes, parse,
    evidence(saved) {
      const { state } = parse(saved, saved);
      return { depositAttempted: state?.action === 'deposit', ...hashes(state) };
    },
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
      const submission = captureSubmission(options);
      const { signal, prepareWallet } = submission;
      signal.throwIfAborted();
      const record = parse(input, input);
      if ((action !== 'deposit' && action !== 'approve' && action !== 'reset') ||
          (await check(record, signal)).step !== action) throw new BridgeError('Review the current Agglayer step.');
      await validateRecipient(record.recipient);
      await network(true);
      await requireTokenBalance(record);
      const call = Object.freeze(build(record, action));
      signal.throwIfAborted();
      await prepareWallet(record.sender, signal, call);
      signal.throwIfAborted();
      const from = action === 'deposit' ? await height() : undefined;
      const after = String(await client.getBlockNumber({ cacheTime: 0 }));
      const { data } = await client.call({ account: call.from, to: call.to, data: call.data, value: call.value });
      if (action !== 'deposit' && data && data !== '0x' && BigInt(data) !== 1n) throw new BridgeError('USDC refused the approval.');
      const gas = await client.estimateGas({ account: call.from, to: call.to, data: call.data, value: call.value });
      const price = await client.getGasPrice();
      const recheck = async () => {
        const [step, balance] = await Promise.all([
          nextStep(record), client.getBalance({ address: call.from }), network(true), requireTokenBalance(record),
        ]);
        if (step !== action) throw new BridgeError('The allowance changed. Check this transfer again.');
        if (balance < call.value + gas * price) throw new BridgeError('Leave enough Sepolia ETH for gas.');
      };
      await recheck();
      // Both reset and approve use ERC-20 approve. A wallet can edit either cap.
      const approvalHash = action === 'deposit' ? record.state?.hash : undefined;
      return dispatchPrepared<FundingRecord, FundingCall>(record, call, { ...submission, recheck }, hash =>
        parse({ ...record, state: { action, after, hash, from, approvalHash } }, record));
    },
  };
}
