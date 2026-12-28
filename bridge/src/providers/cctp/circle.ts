import { createPublicClient, http, isAddressEqual, pad, type Chain, type PublicClient } from 'viem';
import { arbitrumSepolia } from '../../chains.ts';
import { BridgeError } from '../../core/errors.ts';
import { prepareArcDeposit } from '../arc/terms.ts';
import { validateRecipient } from '../../miden/note-inclusion.ts';
import type { FundingRequest, FundingServices } from '../../core/types.ts';
import { arcDomain, burn, cctpAbi, executor, hook, object, parse, parseExpiry, sourceFor, spender, type Transfer } from './terms.ts';

export const iris = 'https://iris-api-sandbox.circle.com/v2';
const minimumSeconds = 30;

export async function connect(services: FundingServices, chain: Chain, signal: AbortSignal): Promise<PublicClient> {
  signal.throwIfAborted();
  const client = createPublicClient({ chain, transport: services.transport?.(chain) ?? http(undefined, { retryCount: 0 }) });
  if (await client.getChainId() !== chain.id) throw new BridgeError('Check the Circle Testnet network.');
  signal.throwIfAborted();
  return client;
}

export async function circle(services: FundingServices, signal: AbortSignal, url: string, post?: unknown): Promise<unknown> {
  signal.throwIfAborted();
  try {
    const response = await (services.fetch ?? fetch)(url, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
      redirect: 'error', cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer',
      ...(post !== undefined && { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(post) }),
    });
    if (response.status === 404 && post === undefined) return;
    if (response.ok) return await response.json();
  } catch { signal.throwIfAborted(); }
  throw new BridgeError('Circle is unavailable. Check this transfer again.');
}

export async function verifyFee(client: PublicClient, t: Transfer) {
  const [fee, token] = await client.readContract({ address: spender, abi: cctpAbi, functionName: 'getFee', args: [t.state.signedQuote] });
  if (fee !== BigInt(t.state.fee) || !isAddressEqual(token, sourceFor(t.route).token)) {
    throw new BridgeError('The signed Circle fee does not match the reviewed USDC fee.');
  }
}

// A newer source block can invalidate a previously successful Iris check.
// On Arbitrum the RPC's L2 height and the contract's block clock differ.
export async function activeSourceBlock(client: PublicClient, t: Transfer) {
  const { expiry } = t.state;
  if (expiry.mode === 'TIMESTAMP') {
    const block = await client.getBlock();
    return block.timestamp + BigInt(minimumSeconds) < BigInt(expiry.expiresAt) ? block.number : undefined;
  }
  const height = await client.getBlockNumber({ cacheTime: 0 });
  if (sourceFor(t.route).chain.id !== arbitrumSepolia.id && height >= BigInt(expiry.expiresAtBlock)) return;
  return height;
}

// Circle checks the source-chain tip. A block time estimate and the host clock
// cannot establish claimability. Charge validation and storage latency to the window.
export async function deadline(services: FundingServices, t: Transfer, signal: AbortSignal) {
  const { token, domain } = sourceFor(t.route);
  const started = performance.now();
  const result = object(await circle(services, signal, iris + '/quote/validate/usdc/' + domain, burn(t).validation));
  const { signedQuote, feeToken, feeTotalAmount, nonce, items, failedChecks, claimable } = result;
  const { expired, secondsRemaining } = object(result.expiry);
  const expiry = parseExpiry(result.expiry);
  const expected = t.state.expiry;
  const sameExpiry = expiry.mode === 'TIMESTAMP'
    ? expected.mode === expiry.mode && expected.expiresAt === expiry.expiresAt
    : expected.mode === expiry.mode && expected.expiresAtBlock === expiry.expiresAtBlock;
  if (typeof signedQuote !== 'string' || signedQuote.toLowerCase() !== t.state.signedQuote.toLowerCase() ||
      typeof feeToken !== 'string' || feeToken.toLowerCase() !== token.toLowerCase() || feeTotalAmount !== t.state.fee ||
      nonce !== '0' || !sameExpiry ||
      !Array.isArray(items) || items.length !== 2 ||
      !['FORWARD', 'PRE_FINALITY'].every(type => items.some(item => item?.type === type && item.argsMatch === true)) ||
      !Array.isArray(failedChecks) || typeof secondsRemaining !== 'number' || !Number.isSafeInteger(secondsRemaining) || secondsRemaining < 0) {
    throw new BridgeError('Circle did not validate the reviewed call, fee and expiry.');
  }
  if (claimable === false && expired === true && secondsRemaining === 0 &&
      failedChecks.length === 1 && failedChecks[0] === 'QUOTE_EXPIRED') return -Infinity;
  if (claimable !== true || expired !== false || failedChecks.length) throw new BridgeError('Circle rejected this quote.');
  return started + (secondsRemaining - minimumSeconds) * 1000;
}

export async function quote(services: FundingServices, request: FundingRequest, signal: AbortSignal) {
  signal.throwIfAborted();
  const { route } = request;
  const { token, domain, chain } = sourceFor(route);
  const { sender, recipient, amount } = prepareArcDeposit(request);
  await validateRecipient(recipient);
  const response = object(await circle(services, signal, iris + '/quote/burn/usdc/' + domain + '/' + arcDomain, {
    amount, feeToken: token, requests: [{ type: 'PRE_FINALITY' },
      { type: 'FORWARD', params: { destinationCaller: pad(executor), hookData: hook({ sender, recipient }) } }],
  }));
  const { issuedAt, signedQuote, feeToken, feeTotalAmount: fee, burnAmount } = response;
  const expiry = parseExpiry(response.expiry);
  if (burnAmount !== amount || typeof feeToken !== 'string' || feeToken.toLowerCase() !== token.toLowerCase() ||
      typeof issuedAt !== 'number' || !Number.isSafeInteger(issuedAt) || issuedAt <= 0 ||
      (expiry.mode === 'TIMESTAMP' && expiry.expiresAt <= issuedAt)) throw new BridgeError('Invalid Circle quote terms.');
  const t = parse({ route, sender, recipient, amount, output: amount, state: { signedQuote, fee, expiry } }, { sender, recipient });
  const client = await connect(services, chain, signal);
  await verifyFee(client, t);
  const [until, block] = await Promise.all([deadline(services, t, signal), activeSourceBlock(client, t)]);
  signal.throwIfAborted();
  if (block === undefined || performance.now() >= until) throw new BridgeError('Circle’s quote expires too soon. Request a new quote.');
  return t;
}
