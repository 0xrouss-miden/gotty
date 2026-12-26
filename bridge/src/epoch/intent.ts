import {
  BASE_MANDATE_TYPESTRING, COMPACT_ADDRESS, EVM_TO_MIDEN_EXTRA_TYPESTRING, getAllocatorAddress, getArbiterAddress,
  getClaimHash, getCompactTypehash, MIDEN_CHAIN_ID, parseQuoteFromPath, TaskType, type Path,
} from '@epoch-protocol/epoch-commons-sdk';
import { getAddress, isAddress, keccak256, maxUint256, toBytes, toHex, zeroAddress, zeroHash, type Address, type Hex } from 'viem';
import { sepolia } from 'viem/chains';
import { BridgeError, isHash } from '../arc.ts';
import type { FundingOwner, FundingRecord, FundingRequest } from '../funding.ts';

function pair(symbol: string, token: Address, faucetId: Hex) {
  return Object.freeze({
    id: `epoch:sepolia:${symbol.toLowerCase()}:miden-testnet:v1`, provider: 'epoch' as const, chain: sepolia,
    symbol, decimals: 18, token, faucetId, destinationSymbol: symbol, destinationDecimals: 6,
  });
}

// The four active receive pairs in bridge-portal's testnet token-connections v6.
export const epochRoutes = Object.freeze([
  pair('USDC', '0x2BB4FfD7E2c6D432b697554Efd77fA13bdbefd69', '0x5b043dcb48d5721106f7a1ceb2b804'),
  pair('DAI', '0xc30f1Ce05d1434d484E9A47283aA925fc8A8699a', '0xd41499b8f142ad9119fd9da357a3b2'),
  pair('USDT', '0xc04d2869665Be874881133943523723Be5782720', '0x0ead4362a745e7d1790d75ea779611'),
  pair('WBTC', '0x9b2a2754a9182fD65360E23afCDf3BeFF51796E9', '0x1b22d80328f58c5171f67a85f170a3'),
]);

export function routeFor(id: string) {
  const route = epochRoutes.find(r => r.id === id);
  if (!route) throw new BridgeError('Select a supported Epoch route from Sepolia.');
  return route;
}

const api = 'https://testnet-dev.epochprotocol.xyz';
const allocator = getAddress(getAllocatorAddress(sepolia.id));
const arbiter = getAddress(getArbiterAddress(sepolia.id));
export const compact = getAddress(COMPACT_ADDRESS);
// Sepolia Epoch allocator has zero leading nibbles, so its compact flag is 0.
// Scope 0 (multichain), reset period 4 (65 minutes), low 88 bits of allocator.
export const lockTag = (4n << 92n) | (BigInt(allocator) & ((1n << 88n) - 1n));
export const lockId = (token: Address) => (lockTag << 160n) | BigInt(token);
const witnessTypeString = BASE_MANDATE_TYPESTRING + ',' + EVM_TO_MIDEN_EXTRA_TYPESTRING;
export const typehash = getCompactTypehash(witnessTypeString);
const taskType = keccak256(toBytes(TaskType.GetTokenOut)).slice(0, 10);
const maxMiden = (1n << 63n) - (1n << 31n);
export const now = () => Math.floor(Date.now() / 1000);

type Terms = Omit<FundingRecord, 'state'> & { state: { nonce: string; expires: number; quotedAt: number } };
type Attempt = Readonly<{ afterBlock: string; hash?: Hex }>;
export const actions = ['disable', 'reset', 'approve', 'deposit', 'recover', 'withdraw'] as const;
export type WalletAction = typeof actions[number];
export type EpochRecord = Terms & {
  state: Readonly<Partial<Record<WalletAction, Attempt>> & { claimHash: Hex; allocation?: true }>;
};

function body(t: Terms, isRegisteredOnchain: boolean) {
  const { sender: sponsor, recipient, amount, output, state: { nonce, expires } } = t;
  const { token, faucetId } = routeFor(t.route);
  const mandate = {
    tokenIn: token, tokenInAmount: amount, tokenOut: zeroAddress, minTokenOut: output,
    destinationChainId: String(MIDEN_CHAIN_ID), taskType, protocolHashIdentifier: zeroHash,
    recipient: sponsor, midenRecipientAccount: recipient, midenFaucetId: faucetId,
  };
  return {
    chainId: String(sepolia.id), witnessTypeString, sponsorSignature: '0x', isRegisteredOnchain,
    compact: { arbiter, sponsor, nonce, expires: String(expires), id: String(lockId(token)),
      lockTag: toHex(lockTag, { size: 12 }), token, amount, mandate },
  };
}

function claim(t: Terms) {
  return getClaimHash({ ...body(t, false).compact, lockTag }, witnessTypeString);
}

function uint(value: unknown): value is string {
  return typeof value === 'string' && /^(0|[1-9]\d{0,77})$/.test(value) && BigInt(value) <= maxUint256;
}

function source(value: unknown, owner: FundingOwner) {
  const { route, sender, recipient, amount } = (value ?? {}) as Partial<FundingRecord>;
  if (!route || typeof sender !== 'string' || !isAddress(sender) || sender === zeroAddress ||
      sender.toLowerCase() !== owner.sender.toLowerCase() || typeof recipient !== 'string' ||
      !/^0x[0-9a-f]{30}$/.test(recipient) || recipient !== owner.recipient || !uint(amount) || amount === '0') {
    throw new BridgeError('Check the Epoch sender, Miden Testnet account and positive Sepolia amount.');
  }
  return { route: routeFor(route).id, sender: getAddress(sender), recipient: recipient as Hex, amount };
}

export function parse(value: unknown, owner: FundingOwner): EpochRecord {
  const input = source(value, owner);
  const { output, state } = value as EpochRecord;
  if (!uint(output) || output === '0' || BigInt(output) > maxMiden || !state || !uint(state.nonce) ||
      !Number.isSafeInteger(state.quotedAt) || state.quotedAt <= 0 || state.quotedAt > now() ||
      !Number.isSafeInteger(state.expires) || state.expires <= state.quotedAt || state.expires > state.quotedAt + 86400 ||
      (state.allocation !== undefined && state.allocation !== true) ||
      ((state.allocation || state.recover || state.withdraw) && !state.deposit?.hash)) {
    throw new BridgeError('Invalid Epoch quote or deposit checkpoint.');
  }
  const { nonce, expires, quotedAt, claimHash, allocation } = state;
  const terms = { ...input, output, state: { nonce, expires, quotedAt } };
  if (claimHash !== claim(terms)) throw new BridgeError('The Epoch commitment does not match the reviewed transfer.');
  const attempts: Partial<Record<WalletAction, Attempt>> = {};
  let last: Attempt | undefined;
  for (const action of actions) {
    const attempt = state[action];
    if (attempt === undefined) continue;
    if (!attempt || typeof attempt.afterBlock !== 'string' || !/^(0|[1-9]\d{0,18})$/.test(attempt.afterBlock) ||
        (attempt.hash !== undefined && !isHash(attempt.hash)) ||
        (last && (!last.hash || BigInt(last.afterBlock) >= BigInt(attempt.afterBlock)))) {
      throw new BridgeError('Invalid Epoch transaction checkpoint.');
    }
    last = attempts[action] = Object.freeze({ afterBlock: attempt.afterBlock, ...(attempt.hash && { hash: attempt.hash }) });
  }
  return Object.freeze({ ...input, output, state: Object.freeze({ ...terms.state, claimHash, ...attempts,
    ...(allocation && { allocation }) }) });
}

export function update(t: EpochRecord, patch: Partial<EpochRecord['state']>) {
  return parse({ ...t, state: { ...t.state, ...patch } }, t);
}

export const quoteDeadline = (t: Terms) => Math.min(t.state.quotedAt + 60, t.state.expires);

function quotePath(path: Path, route: ReturnType<typeof routeFor>) {
  try {
    const quote = parseQuoteFromPath(path);
    const items = path.flat(2);
    const tokens = items.filter(item => item.token);
    const first = tokens[0];
    const last = tokens.at(-1);
    const destination = items.filter(item => item.chain).at(-1)?.chain;
    if (quote && destination?.chainId === MIDEN_CHAIN_ID &&
        first.name.toLowerCase() === route.token.toLowerCase() && first.token?.decimals === route.decimals &&
        last?.name.toLowerCase() === route.faucetId && last.token?.decimals === route.destinationDecimals &&
        last.token.contractAddress.Miden.toLowerCase() === route.faucetId) return quote;
  } catch { /* Treat malformed SDK paths as unusable quotes. */ }
  throw new BridgeError('Invalid Epoch quote path.');
}

type Health = {
  status: string;
  allocatorAddresses: Record<number, string>;
  arbiterAddresses: Record<number, string>;
  compactAddresses: Record<number, string>;
  compactLockResetPeriod: number;
  compactLockScope: number;
  compactExpirySeconds: number;
  compactExpiryBufferSeconds: number;
  midenRecallBufferBlocks: number;
  midenVirtualChainId: number;
  midenTestnetVirtualChainId: number;
  midenMainnetVirtualChainId: number;
};

export function epochApi(fetcher: typeof fetch) {
  async function request<T>(path: string, signal: AbortSignal, payload?: unknown): Promise<T> {
    signal.throwIfAborted();
    try {
      const response = await fetcher(api + path, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
        redirect: 'error', cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer',
        ...(payload !== undefined && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) }),
      });
      if (response.ok) {
        const data = await response.json();
        signal.throwIfAborted();
        if (data?.code === 'NO_QUOTE_AVAILABLE') throw new BridgeError('Epoch has no quote for this token and amount right now.');
        if (data && typeof data === 'object' && data.success !== false && !data.error) return data;
      }
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof BridgeError) throw error;
    }
    throw new BridgeError('Epoch is unavailable. Check this transfer again.');
  }

  async function lifetime(signal: AbortSignal) {
    const h = await request<Health>('/health', signal);
    const same = (address: string, expected: Address) => typeof address === 'string' && address.toLowerCase() === expected.toLowerCase();
    const positive = (n: number) => Number.isSafeInteger(n) && n > 0;
    if (h.status !== 'healthy' || !same(h.allocatorAddresses?.[sepolia.id], allocator) ||
        !same(h.arbiterAddresses?.[sepolia.id], arbiter) || !same(h.compactAddresses?.[sepolia.id], compact) ||
        h.compactLockResetPeriod !== 4 || h.compactLockScope !== 0 ||
        h.midenVirtualChainId !== MIDEN_CHAIN_ID || h.midenTestnetVirtualChainId !== MIDEN_CHAIN_ID ||
        !positive(h.midenMainnetVirtualChainId) || !Number.isSafeInteger(h.midenRecallBufferBlocks) || h.midenRecallBufferBlocks < 0 ||
        !positive(h.compactExpirySeconds) || !positive(h.compactExpiryBufferSeconds) ||
        h.compactExpirySeconds + h.compactExpiryBufferSeconds > 86400) {
      throw new BridgeError('Epoch cannot confirm the Sepolia deployment or lock settings.');
    }
    return h.compactExpirySeconds + h.compactExpiryBufferSeconds;
  }

  async function estimate(t: Terms, signal: AbortSignal) {
    const result = await request<{
      resourceLockRequired: boolean; tokenIn?: string; tokenOut?: string; tokenInDecimals?: number;
      path?: Path[];
    }>('/checkIfDepositNeeded', signal, body(t, false));
    const route = routeFor(t.route);
    const path = result.path?.length ? quotePath(result.path[0], route) : undefined;
    const input = result.tokenIn ?? path?.tokenIn;
    const output = result.tokenOut ?? path?.tokenOut;
    if (result.resourceLockRequired !== true || input !== t.amount ||
        (result.tokenInDecimals !== undefined && result.tokenInDecimals !== route.decimals) ||
        !uint(output) || output === '0' || BigInt(output) > maxMiden || BigInt(output) < BigInt(t.output) ||
        (path && (path.tokenIn !== input || path.tokenOut !== output))) {
      throw new BridgeError('Epoch cannot confirm the amount or reviewed minimum payout. Request a new quote.');
    }
    if (now() >= quoteDeadline(t)) throw new BridgeError('The Epoch quote expired. Request a new quote.');
    return output;
  }

  async function quote(input: FundingRequest, signal: AbortSignal) {
    if (typeof input.amount !== 'bigint') throw new BridgeError('Use Epoch token base units.');
    const transfer = source({ ...input, amount: String(input.amount) }, input);
    const seconds = await lifetime(signal);
    const { nonce } = await request<{ nonce: string }>(`/suggested-nonce/${sepolia.id}/${transfer.sender}`, signal);
    if (!uint(nonce) && !(typeof nonce === 'string' && /^0x[\da-f]{1,64}$/i.test(nonce))) {
      throw new BridgeError('Epoch did not provide a valid nonce.');
    }
    const quotedAt = now();
    const state = { nonce: String(BigInt(nonce)), quotedAt, expires: quotedAt + seconds };
    const output = await estimate({ ...transfer, state, output: '0' }, signal);
    const terms = { ...transfer, output, state };
    return parse({ ...terms, state: { ...state, claimHash: claim(terms) } }, input);
  }

  async function verify(t: EpochRecord, signal: AbortSignal) {
    if (t.state.expires - t.state.quotedAt !== await lifetime(signal)) {
      throw new BridgeError('Epoch timing changed. Request a new quote.');
    }
    await estimate(t, signal);
  }

  async function settlement(t: EpochRecord, signal: AbortSignal) {
    const rows = await request<{ chainId: number; status: string; transactionHash?: string }[]>(
      `/intentStatus/${t.sender}/${t.state.nonce}`, signal);
    if (!Array.isArray(rows) || rows.some(row => /^(failed|reverted)$/i.test(row?.status))) return;
    const dest = rows.filter(row => Number(row?.chainId) === MIDEN_CHAIN_ID);
    if (dest.length && dest.every(row => /^(success|completed)$/i.test(row.status) && isHash(row.transactionHash))) {
      return dest[0].transactionHash as Hex;
    }
  }

  return { quote, verify, settlement,
    allocate: (t: EpochRecord, signal: AbortSignal) => request('/compact', signal, body(t, true)) };
}
