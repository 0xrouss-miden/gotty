import {
  BASE_MANDATE_TYPESTRING, COMPACT_ADDRESS, EVM_TO_MIDEN_EXTRA_TYPESTRING, getAllocatorAddress, getArbiterAddress,
  getClaimHash, getCompactTypehash, MIDEN_CHAIN_ID, parseQuoteFromPath, TaskType, type Path,
} from '@epoch-protocol/epoch-commons-sdk';
import { getAddress, isAddress, keccak256, maxUint256, toBytes, toHex, zeroAddress, zeroHash, type Address, type Hex } from 'viem';
import { sepolia } from '../../chains.ts';
import { Deadline, type ClockReading } from '../../core/deadline.ts';
import { BridgeError } from '../../core/errors.ts';
import { isHash, isTransactionHash, maxMidenAmount, midenTransactionId } from '../../core/validation.ts';
import { validateRecipient } from '../../miden/recipient.ts';
import type { FundingOwner, FundingRecord, FundingRequest } from '../../core/types.ts';
import { epochRoutes } from '../../catalog.ts';

export { epochRoutes };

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
const now = () => Math.floor(Date.now() / 1000);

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
  if (!uint(output) || output === '0' || BigInt(output) > maxMidenAmount || !state || !uint(state.nonce) ||
      !Number.isSafeInteger(state.quotedAt) || state.quotedAt <= 0 ||
      !Number.isSafeInteger(state.expires) || state.expires <= state.quotedAt || state.expires > state.quotedAt + 86400 ||
      !Number.isFinite(new Date(state.expires * 1000).getTime()) ||
      (state.allocation !== undefined && state.allocation !== true) ||
      ((state.allocation || state.recover || state.withdraw) && !isTransactionHash(state.deposit?.hash))) {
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
    last = attempts[action] = Object.freeze({ afterBlock: attempt.afterBlock, ...(isTransactionHash(attempt.hash) && { hash: attempt.hash }) });
  }
  return Object.freeze({ ...input, output, state: Object.freeze({ ...terms.state, claimHash, ...attempts,
    ...(allocation && { allocation }) }) });
}

export function update(t: EpochRecord, patch: Partial<EpochRecord['state']>) {
  return parse({ ...t, state: { ...t.state, ...patch } }, t);
}

const quoteWindowSeconds = 60;
export const quoteDeadline = (t: Terms) => Math.min(t.state.quotedAt + quoteWindowSeconds, t.state.expires);

// A clock correction can close the funding window. It must never prevent
// parsing a saved deposit or recording a late wallet reply.
function withinWindow(t: Terms, until = quoteDeadline(t)) {
  const time = now();
  return t.state.quotedAt <= time && time < until;
}

// The shorter quote only limits funding. Registered deposits keep the
// full intent lifetime for allocation, and can still recover after expiry.
export function reviewWindow(t: EpochRecord) {
  const end = t.state.deposit ? t.state.expires : quoteDeadline(t);
  const deadline = new Deadline(end * 1_000 - Date.now());
  return {
    observe({ started, timestamp }: { started: ClockReading; timestamp: bigint }) {
      // Older drafts may have used only the device clock. A future start
      // cannot authorize funding, but must never hide an existing deposit.
      const future = !t.state.deposit && timestamp < BigInt(t.state.quotedAt);
      deadline.limit(started, future ? 0 : Number(BigInt(end) - timestamp) * 1_000);
    },
    active: () => withinWindow(t, end) && !deadline.expired,
  };
}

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
        !uint(output) || output === '0' || BigInt(output) > maxMidenAmount || BigInt(output) < BigInt(t.output) ||
        (path && (path.tokenIn !== input || path.tokenOut !== output))) {
      throw new BridgeError('Epoch cannot confirm the amount or reviewed minimum payout. Request a new quote.');
    }
    if (!withinWindow(t)) throw new BridgeError('The Epoch quote expired. Request a new quote.');
    return output;
  }

  async function quote(input: FundingRequest, signal: AbortSignal, sourceTime: () => Promise<bigint>) {
    if (typeof input.amount !== 'bigint') throw new BridgeError('Use Epoch token base units.');
    const transfer = source({ ...input, amount: String(input.amount) }, input);
    await validateRecipient(transfer.recipient);
    const seconds = await lifetime(signal);
    const { nonce } = await request<{ nonce: string }>(`/suggested-nonce/${sepolia.id}/${transfer.sender}`, signal);
    if (!uint(nonce) && !(typeof nonce === 'string' && /^0x[\da-f]{1,64}$/i.test(nonce))) {
      throw new BridgeError('Epoch did not provide a valid nonce.');
    }
    // The expiry is committed on Sepolia. Neither clock may extend the
    // configured lock lifetime, even when the device is corrected later.
    const blockTime = Number(await sourceTime());
    signal.throwIfAborted();
    const deviceTime = now();
    if (!Number.isSafeInteger(blockTime) || Math.abs(deviceTime - blockTime) >= quoteWindowSeconds) {
      throw new BridgeError('Check the device clock and Sepolia connection before requesting a new Epoch quote.');
    }
    const quotedAt = Math.min(deviceTime, blockTime);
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
    const rows = await request<{ chainId: number | string; status: string; transactionHash?: string | null }[]>(
      `/intentStatus/${t.sender}/${t.state.nonce}`, signal);
    if (!Array.isArray(rows) || rows.some(row => typeof row?.status !== 'string' || /^(failed|reverted)$/i.test(row.status) ||
      (typeof row.chainId !== 'number' && typeof row.chainId !== 'string'))) return;
    const dest = rows.filter(row => row.chainId === MIDEN_CHAIN_ID || row.chainId === String(MIDEN_CHAIN_ID));
    if (dest.length === 1 && /^(success|completed)$/i.test(dest[0].status)) {
      return midenTransactionId(dest[0].transactionHash);
    }
  }

  return { quote, verify, settlement,
    allocate: (t: EpochRecord, signal: AbortSignal) => request('/compact', signal, body(t, true)) };
}
