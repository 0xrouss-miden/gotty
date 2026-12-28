import { encodeFunctionData, erc20Abi, getAddress, isAddress, pad, parseAbi, type Address, type Hex } from 'viem';
import { arcTestnet } from '../../chains.ts';
import { BridgeError } from '../../core/errors.ts';
import type { FundingRecord } from '../../core/types.ts';
import { isHash, isTransactionHash, maxMidenAmount } from '../../core/validation.ts';

// This version pins one deployment. Never take a URL, spender or token from a saved transfer.
export const arcRoute = Object.freeze({
  id: 'circle:arc-testnet:miden-testnet:v1',
  usdc: '0x3600000000000000000000000000000000000000',
  xReserve: '0x008888878f94C0d87defdf0B07f46B93C1934442',
  midenDomain: 10007,
  faucetId: '0x4cbdcaffe75f0a317482224dae6436',
  maxFee: 0n,
} as const);

export const xReserveAbi = parseAbi([
  'function isRemoteDomainRegistered(uint32 remoteDomain) view returns (bool)',
  'function getRemoteToken(uint32 remoteDomain, address localToken) view returns (bytes32)',
  'function depositToRemote(uint256 value, uint32 remoteDomain, bytes32 remoteRecipient, address localToken, uint256 maxFee, bytes hookData)',
  'event DepositedToRemote(address indexed localToken, uint256 value, address indexed localDepositor, bytes32 indexed remoteRecipient, uint32 remoteDomain, bytes32 remoteToken, uint256 maxFee, bytes hookData)',
]);

export type ArcStep = 'approve' | 'deposit';
export type ArcAttempt = Readonly<{ afterBlock: string; hash?: Hex }>;
export type ArcTransfer = Readonly<{
  route: typeof arcRoute.id;
  sender: Address;
  recipient: Hex;
  /** ERC-20 base units, six decimals. */
  amount: string;
  approval?: ArcAttempt;
  deposit?: ArcAttempt;
}>;

export const embeddedId = (id: Hex) => pad(`${id}00`, { size: 32 });

function attempt(value: unknown): ArcAttempt {
  if (value && typeof value === 'object' && 'afterBlock' in value && typeof value.afterBlock === 'string' &&
    /^(0|[1-9]\d{0,18})$/.test(value.afterBlock)) {
    const hash = 'hash' in value ? value.hash : undefined;
    if (hash === undefined || isHash(hash)) {
      return Object.freeze({ afterBlock: value.afterBlock, ...(isTransactionHash(hash) && { hash }) });
    }
  }
  throw new BridgeError('Invalid Arc transaction checkpoint.');
}

// Direct Arc records store attempts at the top level. Funding providers
// store them under state. Never pick one set of attempts over another.
function checkpoints(record: Partial<ArcTransfer & FundingRecord>) {
  const { state, output } = record;
  if (state === undefined && output === undefined) return record;
  if (!state || typeof state !== 'object' || Array.isArray(state) || output !== record.amount ||
      record.approval !== undefined || record.deposit !== undefined ||
      Object.keys(state).some(key => key !== 'approval' && key !== 'deposit')) {
    throw new BridgeError('Invalid Arc transfer.');
  }
  return state as Pick<ArcTransfer, 'approval' | 'deposit'>;
}

/** Validate either Arc record format and return a flat copy for the selected account IDs. */
export function parseArcTransfer(value: unknown, owner: { sender: string; recipient: string }): ArcTransfer {
  const record = (value ?? {}) as Partial<ArcTransfer & FundingRecord>;
  const { route, sender, recipient, amount } = record;
  if (route !== arcRoute.id || typeof sender !== 'string' || !isAddress(sender) || sender.toLowerCase() !== owner.sender.toLowerCase() ||
      typeof recipient !== 'string' || !/^0x[0-9a-f]{30}$/.test(recipient) || recipient !== owner.recipient ||
      typeof amount !== 'string' || !/^[1-9]\d{0,18}$/.test(amount) || BigInt(amount) > maxMidenAmount) {
    throw new BridgeError('Check the Arc sender, Miden Testnet account and positive USDC amount.');
  }
  const { approval, deposit } = checkpoints(record);
  return Object.freeze({ route, sender: getAddress(sender), recipient, amount,
    ...(approval !== undefined && { approval: attempt(approval) }),
    ...(deposit !== undefined && { deposit: attempt(deposit) }) });
}

export function prepareArcDeposit(input: { sender: string; recipient: string; amount: bigint }): ArcTransfer {
  if (typeof input.amount !== 'bigint') throw new BridgeError('Use USDC base units.');
  return parseArcTransfer({ route: arcRoute.id, sender: input.sender, recipient: input.recipient, amount: String(input.amount) }, input);
}

export function arcCall(transfer: ArcTransfer, step: ArcStep) {
  const { usdc, xReserve, midenDomain, maxFee } = arcRoute;
  const amount = BigInt(transfer.amount);
  const call = step === 'approve'
    ? { to: usdc, data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [xReserve, amount] }) }
    : { to: xReserve, data: encodeFunctionData({ abi: xReserveAbi, functionName: 'depositToRemote',
      args: [amount, midenDomain, embeddedId(transfer.recipient), usdc, maxFee, '0x'] }) };
  return Object.freeze({ ...call, from: transfer.sender, chainId: arcTestnet.id });
}
export type ArcCall = ReturnType<typeof arcCall>;
