import {
  concatHex, encodeAbiParameters, encodeFunctionData, encodePacked, erc20Abi, getAbiItem, maxUint256,
  pad, parseAbi, parseAbiParameters, size, stringToHex, toFunctionSignature, type Address, type Chain, type Hex,
} from 'viem';
import { arbitrumSepolia, baseSepolia, sepolia } from 'viem/chains';
import { arcRoute, BridgeError, embeddedId, parseArcTransfer, xReserveAbi, type ArcAttempt } from '../arc.ts';
import type { FundingCall, FundingOwner, FundingRecord, FundingRoute } from '../funding.ts';

export const arcDomain = 26;
export const executor = '0xEdC81040756AcCfF070c21D37b265b9D0b5Ba45e';
export const handler = '0xD05E7D2E7d30b92c5F17d7d0fC575fce231F1A48';
export const spender = '0x8745D906D67C346E5eb1aEEED38Eb87F34DF0C0A';
export const messenger = '0x8FE6B999Dc680CcFDD5Bf7EB0974218be2542DAA';
export const transmitter = '0xE737e5cEBEEBa77EFE34D4aa090756590b1CE275';
export const cctpAbi = parseAbi([
  'function depositForBurnWithHookAndFees(uint256 amount,uint32 destinationDomain,bytes32 mintRecipient,address burnToken,bytes32 destinationCaller,bytes hookData,(bytes signedQuote,address refundAddress) claim) payable',
  'function getFee(bytes signedQuote) pure returns (uint256 totalFee,address feeToken)',
  'function paused() view returns (bool)',
]);

function route(name: string, chain: Chain, domain: number, token: Address) {
  return Object.freeze({
    id: 'circle:' + name + ':miden-testnet:v1', provider: 'xreserve', chain, token, domain,
    symbol: 'USDC', decimals: 6, destinationSymbol: 'USDCx', destinationDecimals: 6, faucetId: arcRoute.faucetId,
  } as const satisfies FundingRoute & { domain: number });
}

export const cctpRoutes = Object.freeze([
  route('sepolia', sepolia, 0, '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238'),
  route('base-sepolia', baseSepolia, 6, '0x036CbD53842c5426634e7929541eC2318f3dCF7e'),
  route('arbitrum-sepolia', arbitrumSepolia, 3, '0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d'),
]);
export function sourceFor(id: string) {
  const source = cctpRoutes.find(r => r.id === id);
  if (!source) throw new BridgeError('Select a supported Circle Testnet route.');
  return source;
}

export type Expiry = { mode: 'TIMESTAMP'; expiresAt: number } | { mode: 'BLOCK_NUMBER'; expiresAtBlock: number };
type Quote = { signedQuote: Hex; fee: string; expiry: Expiry };
export type Transfer = FundingRecord & { state: Quote & { approval?: ArcAttempt; deposit?: ArcAttempt } };

export function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new BridgeError('Invalid Circle data.');
  return value as Record<string, unknown>;
}

export function parseExpiry(value: unknown): Expiry {
  const { mode, expiresAt, expiresAtBlock } = object(value);
  if (mode === 'TIMESTAMP' && typeof expiresAt === 'number' && Number.isSafeInteger(expiresAt) &&
      expiresAt > 0 && expiresAt <= 8_640_000_000_000) return Object.freeze({ mode, expiresAt });
  if (mode === 'BLOCK_NUMBER' && typeof expiresAtBlock === 'number' && Number.isSafeInteger(expiresAtBlock) &&
      expiresAtBlock > 0) return Object.freeze({ mode, expiresAtBlock });
  throw new BridgeError('Invalid Circle quote expiry.');
}

export function parse(value: unknown, owner: FundingOwner): Transfer {
  const { route, amount, output, sender, recipient, state } = object(value);
  const { signedQuote, fee, expiry, approval, deposit } = object(state);
  if (typeof route !== 'string' || output !== amount || typeof signedQuote !== 'string' ||
      signedQuote.length > 16_384 || !/^0x(?:[\da-fA-F]{2})+$/.test(signedQuote) ||
      typeof fee !== 'string' || !/^(0|[1-9]\d{0,77})$/.test(fee)) throw new BridgeError('Invalid Circle quote.');
  sourceFor(route);
  const terms = parseArcTransfer({ route: arcRoute.id, amount, sender, recipient, approval, deposit }, owner);
  if (BigInt(terms.amount) + BigInt(fee) > maxUint256) throw new BridgeError('Invalid Circle fee.');
  return Object.freeze({
    route, sender: terms.sender, recipient: terms.recipient, amount: terms.amount, output: terms.amount,
    state: Object.freeze({ signedQuote: signedQuote as Hex, fee, expiry: parseExpiry(expiry),
      ...(terms.approval && { approval: terms.approval }), ...(terms.deposit && { deposit: terms.deposit }) }),
  });
}

export function total(t: Transfer) { return BigInt(t.amount) + BigInt(t.state.fee); }

// Arc GenericExecutor forwards to DepositForHandler. It fills in the minted
// amount at byte offset 4, immediately after the xReserve function selector.
export function hook({ sender, recipient }: { sender: Address; recipient: Hex }) {
  const { xReserve, midenDomain, usdc, maxFee } = arcRoute;
  const deposit = encodeFunctionData({ abi: xReserveAbi, functionName: 'depositToRemote',
    args: [0n, midenDomain, embeddedId(recipient), usdc, maxFee, '0x'] });
  const action = encodeAbiParameters(parseAbiParameters('address,address,bytes,uint256[]'),
    [xReserve, xReserve, deposit, [4n]]);
  const payload = encodeAbiParameters(parseAbiParameters('uint8,bytes32,address,bytes'), [1, pad(sender), handler, action]);
  const frame = (name: string, data: Hex) => encodePacked(['bytes24', 'uint32', 'uint32', 'bytes'],
    [pad(stringToHex(name), { size: 24, dir: 'right' }), 1, size(data), data]);
  return concatHex([frame('circle-generic-executor', payload), frame('cctp-forward', '0x')]);
}

// One set of arguments for validation, simulation, signing and hash recovery.
export function burn(t: Transfer) {
  const source = sourceFor(t.route);
  const functionName = 'depositForBurnWithHookAndFees';
  const args = [BigInt(t.amount), arcDomain, pad(executor), source.token, pad(executor), hook(t),
    { signedQuote: t.state.signedQuote, refundAddress: t.sender }] as const;
  const method = getAbiItem({ abi: cctpAbi, name: functionName });
  const [amount, domain, mintRecipient, token, caller, hookData, claim] = args;
  return {
    data: encodeFunctionData({ abi: cctpAbi, functionName, args }),
    validation: { abiSignature: toFunctionSignature(method),
      args: [String(amount), String(domain), mintRecipient, token, caller, hookData, [claim.signedQuote, claim.refundAddress]] },
  };
}

export function callFor(t: Transfer, step: 'approve' | 'deposit'): FundingCall {
  const { chain, token } = sourceFor(t.route);
  const action: Pick<FundingCall, 'to' | 'data'> = step === 'approve'
    ? { to: token, data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [spender, total(t)] }) }
    : { to: spender, data: burn(t).data };
  return Object.freeze({ chainId: chain.id, from: t.sender, value: 0n, ...action });
}
