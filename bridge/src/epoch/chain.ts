import {
  createPublicClient, encodeFunctionData, erc20Abi, http, isAddressEqual, parseAbi, parseEventLogs, toHex,
  TransactionReceiptNotFoundError, type Hex, type TransactionReceipt,
} from 'viem';
import { sepolia } from 'viem/chains';
import { BridgeError, isHash } from '../arc.ts';
import type { FundingCall, FundingServices } from '../funding.ts';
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
    const logs = receipt.logs.filter(l => !l.removed && isAddressEqual(l.address, compact));
    const events = parseEventLogs({ abi, eventName: 'CompactRegistered', logs, strict: true });
    const registration = events[0]?.args;
    if (events.length !== 1 || !isAddressEqual(registration.sponsor, t.sender) ||
        registration.claimHash !== t.state.claimHash || registration.typehash !== typehash) {
      throw new BridgeError('The Compact registration does not match this Epoch deposit.');
    }
  }
  if (action === 'withdraw') {
    const logs = receipt.logs.filter(l => !l.removed && isAddressEqual(l.address, token));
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

  async function lock(t: EpochRecord) {
    const id = lockId(routeFor(t.route).token);
    const { timestamp, number: blockNumber } = await client.getBlock();
    const contract = { address: compact, abi, blockNumber } as const;
    const args = [t.sender, id] as const;
    const [balance, [status, readyAt]] = await Promise.all([
      client.readContract({ ...contract, functionName: 'balanceOf', args }),
      client.readContract({ ...contract, functionName: 'getForcedWithdrawalStatus', args }),
    ]);
    if (status > 2) throw new BridgeError('Unknown Epoch withdrawal state.');
    return { balance, status, readyAt, timestamp, blockNumber };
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
    const hash = attempt.hash ?? recoveredHash ??
      (action === 'deposit' ? await findDeposit(t, after).catch(() => undefined) : undefined);
    if (!hash) return;
    if (!isHash(hash)) throw new BridgeError('Enter the original Sepolia transaction hash.');
    const result = await client.getTransactionReceipt({ hash }).catch(error => {
      if (!(error instanceof TransactionReceiptNotFoundError)) throw error;
    });
    if (!result) {
      if (recoveredHash) throw new BridgeError('No confirmed Sepolia transaction was found for this hash yet.');
      return;
    }
    const tx = await client.getTransaction({ hash });
    const call = walletCall(t, action);
    if (result.blockNumber <= after || result.transactionHash.toLowerCase() !== hash.toLowerCase() ||
        !result.to || !isAddressEqual(result.to, call.to) || !isAddressEqual(result.from, t.sender) ||
        tx.hash.toLowerCase() !== hash.toLowerCase() || tx.blockNumber !== result.blockNumber ||
        !tx.to || !isAddressEqual(tx.to, call.to) || !isAddressEqual(tx.from, t.sender) ||
        tx.input.toLowerCase() !== call.data.toLowerCase() || tx.value !== 0n ||
        (result.status !== 'success' && result.status !== 'reverted')) {
      throw new BridgeError('The Sepolia transaction does not match this Epoch action.');
    }
    if (result.status === 'success') evidence(t, action, result);
    return result;
  }

  async function simulate(t: EpochRecord, action: WalletAction, call: FundingCall) {
    const { token } = routeFor(t.route);
    if (action !== 'recover' && action !== 'withdraw') {
      const balance = await client.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [t.sender] });
      if (balance < BigInt(t.amount)) throw new BridgeError('Insufficient Sepolia token balance for this Epoch transfer.');
    }
    const afterBlock = String(await client.getBlockNumber({ cacheTime: 0 }));
    const { data } = await client.call({ account: call.from, to: call.to, data: call.data, value: call.value });
    if (!data || !isHash(data) || (action === 'recover' ? BigInt(data) === 0n :
        BigInt(data) !== (action === 'deposit' ? lockId(token) : 1n))) {
      throw new BridgeError('Sepolia could not simulate this Epoch action.');
    }
    return afterBlock;
  }

  return { network, lock, allowance, registered, receipt, simulate };
}
