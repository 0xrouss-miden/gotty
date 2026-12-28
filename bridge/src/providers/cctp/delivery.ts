import {
  encodePacked, isAddressEqual, pad, parseAbi, parseEventLogs, size, sliceHex, TransactionReceiptNotFoundError,
  zeroHash, type Hex, type PublicClient, type TransactionReceipt,
} from 'viem';
import { arcTestnet } from '../../chains.ts';
import { arcRoute, embeddedId, xReserveAbi } from '../arc/terms.ts';
import { BridgeError } from '../../core/errors.ts';
import { canonicalHash, isHash, isTransactionHash } from '../../core/validation.ts';
import { logsAt, transferHashes } from '../../core/source-receipt.ts';
import { arcNoteId, readNonce } from '../arc/attestation.ts';
import { readNoteBlock } from '../../miden/note-inclusion.ts';
import type { FundingServices, ProviderStatus } from '../../core/types.ts';
import { circle, connect, iris } from './circle.ts';
import { arcDomain, executor, handler, hook, messenger, object, sourceFor, spender, transmitter, type Transfer } from './terms.ts';

const messageAbi = parseAbi(['event MessageSent(bytes message)']);
const executionAbi = parseAbi(['event Executed(bytes4 indexed transport,uint8 version,address indexed handler,address indexed token,uint256 amount,bytes32 nonce)']);

async function receiptFor(client: PublicClient, hash: Hex) {
  try {
    const receipt = await client.getTransactionReceipt({ hash });
    if (receipt.transactionHash.toLowerCase() !== hash.toLowerCase() || !receipt.blockNumber || !isHash(receipt.blockHash) ||
        (receipt.status !== 'success' && receipt.status !== 'reverted')) throw new BridgeError('Invalid Circle receipt.');
    return receipt;
  } catch (error) { if (!(error instanceof TransactionReceiptNotFoundError)) throw error; }
}

// MessageV2 (148 bytes), BurnMessageV2 (228 bytes), then the complete handler hook.
// The source messenger sets the minimum finality and maximum fee. Keep both
// fields for the comparison with the attested message.
export function readBurn(receipt: TransactionReceipt, t: Transfer) {
  const events = parseEventLogs({ abi: messageAbi, logs: logsAt(receipt, transmitter), strict: true });
  if (events.length !== 1) throw new BridgeError('Expected one Circle burn message.');
  const raw = events[0].args.message.toLowerCase() as Hex;
  const { domain, token } = sourceFor(t.route);
  const expectedHeader = encodePacked(['uint32', 'uint32', 'uint32'], [1, domain, arcDomain]);
  const expectedBody = encodePacked(['uint32', 'bytes32', 'bytes32', 'uint256', 'bytes32'],
    [1, pad(token), pad(executor), BigInt(t.amount), pad(spender)]);
  if (size(raw) <= 376 || sliceHex(raw, 0, 12) !== expectedHeader ||
      sliceHex(raw, 44, 76) !== pad(messenger).toLowerCase() || sliceHex(raw, 76, 108) !== pad(messenger).toLowerCase() ||
      sliceHex(raw, 108, 140) !== pad(executor).toLowerCase() || sliceHex(raw, 148, 280) !== expectedBody.toLowerCase() ||
      sliceHex(raw, 376) !== hook(t).toLowerCase()) throw new BridgeError('The Circle burn does not match this transfer.');
  return raw;
}

// Circle fills in only the nonce, executed finality, executed fee and expiration block.
function immutable(message: Hex) {
  return [sliceHex(message, 0, 12), sliceHex(message, 44, 144), sliceHex(message, 148, 312), sliceHex(message, 376)].join('');
}

function forwarding(response: unknown, source: Hex) {
  if (response === undefined) return;
  const { messages } = object(response);
  if (!Array.isArray(messages)) throw new BridgeError('Invalid Circle forwarding response.');
  const matches: { hash: Hex; nonce: Hex }[] = [];
  const expected = immutable(source);
  for (const entry of messages) {
    const { message, forwardTxHash } = object(entry);
    if (!isTransactionHash(forwardTxHash) || typeof message !== 'string' || message.length !== source.length ||
        !/^0x[\da-f]+$/i.test(message)) continue;
    const attested = message.toLowerCase() as Hex;
    const nonce = sliceHex(attested, 12, 44);
    if (nonce !== zeroHash && immutable(attested) === expected) matches.push({ hash: canonicalHash(forwardTxHash), nonce });
  }
  if (matches.length > 1) throw new BridgeError('Multiple Circle forwarding transactions match this burn.');
  return matches[0];
}

function verifyArc(receipt: TransactionReceipt, t: Transfer, nonce: Hex) {
  const { usdc, xReserve, faucetId, midenDomain } = arcRoute;
  const executions = parseEventLogs({ abi: executionAbi, logs: logsAt(receipt, executor), strict: true });
  const deposits = parseEventLogs({ abi: xReserveAbi, logs: logsAt(receipt, xReserve), strict: true });
  const execution = executions[0]?.args;
  const deposit = deposits[0]?.args;
  if (receipt.status !== 'success' || executions.length !== 1 || execution.transport !== '0x00000001' ||
      execution.version !== 1 || execution.nonce !== nonce || execution.amount !== BigInt(t.amount) ||
      !isAddressEqual(execution.handler, handler) || !isAddressEqual(execution.token, usdc) ||
      deposits.length !== 1 || deposit.value !== execution.amount || deposit.maxFee !== 0n || deposit.hookData !== '0x' ||
      !isAddressEqual(deposit.localDepositor, handler) || !isAddressEqual(deposit.localToken, usdc) ||
      deposit.remoteDomain !== midenDomain || deposit.remoteToken !== embeddedId(faucetId) ||
      deposit.remoteRecipient !== embeddedId(t.recipient)) throw new BridgeError('The Arc execution does not match the Circle burn.');
}

export async function delivery(services: FundingServices, signal: AbortSignal, t: Transfer, source: Hex): Promise<ProviderStatus> {
  const sourceHash = t.state.deposit?.hash;
  if (!sourceHash) throw new BridgeError('Missing Circle source hash.');
  const pending = { transfer: t, ...transferHashes(sourceHash, t.state.approval?.hash), step: 'pending' as const };
  const path = iris + '/messages/' + sourceFor(t.route).domain + '?transactionHash=' + canonicalHash(sourceHash);
  const forward = forwarding(await circle(services, signal, path), source);
  if (!forward) return { ...pending, message: 'Circle is forwarding your USDC to Arc Testnet.' };
  const arc = await connect(services, arcTestnet, signal);
  const receipt = await receiptFor(arc, forward.hash);
  if (!receipt) return { ...pending, message: 'Waiting for the Arc forwarding transaction.' };
  verifyArc(receipt, t, forward.nonce);
  const attestation = await circle(services, signal, 'https://xreserve-api-testnet.circle.com/v1/attestations?txHash=' + forward.hash);
  const deposit = { route: arcRoute.id, sender: handler, recipient: t.recipient, amount: t.amount } as const;
  const nonce = attestation === undefined ? undefined : readNonce(attestation, deposit);
  if (!nonce) return { ...pending, message: 'Waiting for Circle’s xReserve attestation.' };
  const noteId = await arcNoteId(deposit, nonce);
  signal.throwIfAborted();
  const block = await (services.getNoteBlock?.(noteId, signal) ?? readNoteBlock(noteId, services.midenRpcUrl ?? 'https://rpc.testnet.miden.io', signal));
  if (block === undefined) return { ...pending, message: 'Waiting for Miden to include the USDCx note.' };
  if (!Number.isSafeInteger(block) || block < 0 || block > 0xffffffff) throw new BridgeError('Invalid Miden inclusion block.');
  return { ...pending, step: 'delivered', noteId, block, message: 'Your public USDCx note is ready to claim.' };
}
