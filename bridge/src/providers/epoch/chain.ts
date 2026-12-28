import {
  createPublicClient, encodeFunctionData, erc20Abi, http, isAddressEqual, parseAbi, parseEventLogs, toHex, TransactionNotFoundError,
  type Hex, type TransactionReceipt,
} from 'viem';
import { sepolia } from '../../chains.ts';
import { readClock } from '../../core/deadline.ts';
import { BridgeError } from '../../core/errors.ts';
import { canonicalHash, isHash } from '../../core/validation.ts';
import type { FundingCall, FundingServices } from '../../core/types.ts';
import { logsAt, sourceReceipt } from '../../core/source-receipt.ts';
import { compact, lockId, lockTag, routeFor, typehash, type EpochRecord, type WalletAction } from './intent.ts';

const abi = parseAbi([
  'event CompactRegistered(address indexed sponsor, bytes32 claimHash, bytes32 typehash)',
  'function getForcedWithdrawalStatus(address account, uint256 id) view returns (uint8 status, uint256 withdrawableAt)',
  'function balanceOf(address owner, uint256 id) view returns (uint256)',
  'function isRegistered(address sponsor, bytes32 claimHash, bytes32 typehash) view returns (bool)',
  'function depositERC20AndRegister(address token, bytes12 lockTag, uint256 amount, bytes32 claimHash, bytes32 typehash) returns (uint256 id)',
  'function enableForcedWithdrawal(uint256 id) returns (uint256 withdrawableAt)',
  'function disableForcedWithdrawal(uint256 id) returns (bool)',
  'function forcedWithdrawal(uint256 id, address recipient, uint256 amount) returns (bool)',
]);

export function walletCall(t: EpochRecord, action: WalletAction): FundingCall {
  const { token } = routeFor(t.route);
  const amount = BigInt(t.amount);
  const call = { chainId: sepolia.id, from: t.sender, to: compact, value: 0n };
  switch (action) {
    case 'disable':
      return { ...call, data: encodeFunctionData({ abi, functionName: 'disableForcedWithdrawal', args: [lockId(token)] }) };
    case 'reset':
    case 'approve':
      return { ...call, to: token, data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve',
        args: [compact, action === 'reset' ? 0n : amount] }) };
    case 'deposit':
      return { ...call, data: encodeFunctionData({ abi, functionName: 'depositERC20AndRegister',
        args: [token, toHex(lockTag, { size: 12 }), amount, t.state.claimHash, typehash] }) };
    case 'recover':
      return { ...call, data: encodeFunctionData({ abi, functionName: 'enableForcedWithdrawal', args: [lockId(token)] }) };
    case 'withdraw':
      return { ...call, data: encodeFunctionData({ abi, functionName: 'forcedWithdrawal', args: [lockId(token), t.sender, amount] }) };
  }
}

function evidence(t: EpochRecord, action: WalletAction, receipt: TransactionReceipt) {
  const { token } = routeFor(t.route);
  if (action === 'deposit') {
    const logs = logsAt(receipt, compact);
    const events = parseEventLogs({ abi, eventName: 'CompactRegistered', logs, strict: true });
    const registration = events[0]?.args;
    if (events.length !== 1 || !isAddressEqual(registration.sponsor, t.sender) ||
        registration.claimHash !== t.state.claimHash || registration.typehash !== typehash) {
      throw new BridgeError('The Compact registration does not match this Epoch deposit.');
    }
  }
  if (action === 'withdraw') {
    const logs = logsAt(receipt, token);
    const events = parseEventLogs({ abi: erc20Abi, eventName: 'Transfer', logs, strict: true });
    if (!events.some(({ args }) => isAddressEqual(args.from, compact) && isAddressEqual(args.to, t.sender) &&
        args.value === BigInt(t.amount))) throw new BridgeError('The Epoch refund could not be verified.');
  }
}

export function epochChain(services: FundingServices) {
  const client = createPublicClient({ chain: sepolia, transport: services.transport?.(sepolia) ?? http(undefined, { retryCount: 0 }) });

  async function network() {
    if (await client.getChainId() !== sepolia.id) throw new BridgeError('Expected Ethereum Sepolia for Epoch.');
  }

  async function timestamp() {
    return (await client.getBlock()).timestamp;
  }

  async function lock(t: EpochRecord) {
    const id = lockId(routeFor(t.route).token);
    const started = readClock();
    const { timestamp, number: blockNumber } = await client.getBlock();
    const contract = { address: compact, abi, blockNumber } as const;
    const args = [t.sender, id] as const;
    const [balance, [status, readyAt]] = await Promise.all([
      client.readContract({ ...contract, functionName: 'balanceOf', args }),
      client.readContract({ ...contract, functionName: 'getForcedWithdrawalStatus', args }),
    ]);
    if (status > 2) throw new BridgeError('Unknown Epoch withdrawal state.');
    return { balance, status, readyAt, timestamp, blockNumber, started };
  }

  async function allowance(t: EpochRecord) {
    return client.readContract({ address: routeFor(t.route).token, abi: erc20Abi, functionName: 'allowance',
      args: [t.sender, compact] });
  }

  async function registered(t: EpochRecord, blockNumber: bigint) {
    return client.readContract({ address: compact, abi, functionName: 'isRegistered', blockNumber,
      args: [t.sender, t.state.claimHash, typehash] });
  }

  async function findDeposit(t: EpochRecord, after: bigint) {
    const tip = await client.getBlockNumber({ cacheTime: 0 });
    if (tip <= after) return;
    const logs = await client.getLogs({ address: compact, event: abi[0], strict: true, args: { sponsor: t.sender },
      fromBlock: after + 1n, toBlock: tip > after + 1000n ? after + 1000n : tip });
    const match = logs.filter(l => !l.removed && l.args.claimHash === t.state.claimHash && l.args.typehash === typehash);
    if (match.length === 1) return match[0].transactionHash;
  }

  async function receipt(t: EpochRecord, action: WalletAction, recoveredHash?: Hex) {
    const attempt = t.state[action]!;
    const after = BigInt(attempt.afterBlock);
    const result = await sourceReceipt(client, 'Epoch', walletCall(t, action), after, attempt.hash,
      recoveredHash, action === 'deposit' ? () => findDeposit(t, after) : undefined);
    if (!result) return;
    if (result.status === 'success') evidence(t, action, result);
    return result;
  }

  async function requireBalance(t: EpochRecord) {
    const balance = await client.readContract({ address: routeFor(t.route).token, abi: erc20Abi,
      functionName: 'balanceOf', args: [t.sender] });
    if (balance < BigInt(t.amount)) throw new BridgeError('Insufficient Sepolia token balance for this Epoch transfer.');
  }

  async function simulate(t: EpochRecord, action: WalletAction, call: FundingCall) {
    const { token } = routeFor(t.route);
    const afterBlock = String(await client.getBlockNumber({ cacheTime: 0 }));
    const { data } = await client.call({ account: call.from, to: call.to, data: call.data, value: call.value });
    if (!data || !isHash(data) || (action === 'recover' ? BigInt(data) === 0n :
        BigInt(data) !== (action === 'deposit' ? lockId(token) : 1n))) {
      throw new BridgeError('Sepolia could not simulate this Epoch action.');
    }
    return afterBlock;
  }

  async function missing(hash?: Hex) {
    if (!hash) return true;
    try { await client.getTransaction({ hash: canonicalHash(hash) }); return false; }
    catch (error) {
      if (error instanceof TransactionNotFoundError) return true;
      throw error;
    }
  }

  return { network, timestamp, lock, allowance, registered, receipt, requireBalance, simulate, missing };
}
