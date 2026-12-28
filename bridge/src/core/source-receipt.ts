import {
  isAddressEqual, TransactionNotFoundError, TransactionReceiptNotFoundError,
  type Address, type Hex, type PublicClient, type TransactionReceipt,
} from 'viem';
import { BridgeError } from './errors.ts';
import { canonicalHash, isHash, isTransactionHash } from './validation.ts';
import type { FundingCall } from './types.ts';

type Source = Pick<PublicClient, 'getTransaction' | 'getTransactionReceipt'>;

/** Missing hashes stay absent in memory as well as after a JSON round trip. */
export function transferHashes(sourceHash?: Hex, approvalHash?: Hex) {
  return { ...(sourceHash && { sourceHash }), ...(approvalHash && { approvalHash }) };
}

function sameHash(actual: unknown, expected: Hex) {
  return isHash(actual) && actual.toLowerCase() === expected.toLowerCase();
}

export function logsAt(receipt: TransactionReceipt, address: Address) {
  return receipt.logs.filter(log => !log.removed && isAddressEqual(address, log.address) &&
    log.blockNumber === receipt.blockNumber && sameHash(log.blockHash, receipt.blockHash) &&
    sameHash(log.transactionHash, receipt.transactionHash));
}

async function read(client: Source, hash: Hex) {
  try { return await client.getTransactionReceipt({ hash: canonicalHash(hash) }); }
  catch (error) { if (!(error instanceof TransactionReceiptNotFoundError)) throw error; }
}

// Wallets can edit the ERC-20 spending cap. Require the exact approve method
// and spender, then use live allowance for the next step. Deposits stay exact.
function sameInput(expected: Hex, actual: Hex) {
  const lower = actual.toLowerCase();
  if (lower === expected.toLowerCase()) return true;
  return expected.startsWith('0x095ea7b3') && expected.length === 138 && lower.length === 138 &&
    lower.slice(0, 74) === expected.slice(0, 74).toLowerCase();
}

/** Never replace a mined hash. An event alone cannot distinguish two
 * identical calls. Automatic replacement also needs the original nonce. */
export async function sourceReceipt(client: Source, provider: string, call: FundingCall, after: bigint,
  original?: Hex, supplied?: Hex, discover?: () => Promise<Hex | undefined>) {
  if (supplied !== undefined && (!isTransactionHash(supplied) || supplied.toLowerCase() === original?.toLowerCase())) {
    throw new BridgeError('Enter the missing transaction hash or its confirmed replacement.');
  }
  let hash = original;
  let receipt = hash && await read(client, hash);
  if (receipt && supplied) throw new BridgeError('The original transaction is already confirmed.');
  if (!receipt) {
    hash = supplied ?? await discover?.().catch(() => undefined);
    if (!hash || hash.toLowerCase() === original?.toLowerCase()) return;
    if (!isTransactionHash(hash)) throw new BridgeError('Invalid source transaction hash.');
    receipt = await read(client, hash);
    if (!receipt) {
      if (supplied) throw new BridgeError('No confirmed receipt was found for this hash yet.');
      return;
    }
  }
  if (!hash) return;
  const tx = await client.getTransaction({ hash: canonicalHash(hash) });
  if (receipt.blockNumber <= after || !isHash(receipt.blockHash) || tx.blockNumber !== receipt.blockNumber ||
      !sameHash(tx.blockHash, receipt.blockHash) || !sameHash(receipt.transactionHash, hash) ||
      !sameHash(tx.hash, hash) || tx.value !== call.value || !sameInput(call.data, tx.input) ||
      !tx.to || !receipt.to || !isAddressEqual(tx.to, call.to) || !isAddressEqual(receipt.to, call.to) ||
      !isAddressEqual(tx.from, call.from) || !isAddressEqual(receipt.from, call.from) ||
      (receipt.status !== 'success' && receipt.status !== 'reverted')) {
    throw new BridgeError('This transaction does not match the reviewed ' + provider + ' call.');
  }
  if (original && hash !== original) {
    const prior = await client.getTransaction({ hash: canonicalHash(original) }).catch(error => {
      if (!(error instanceof TransactionNotFoundError)) throw error;
    });
    const sameNonce = prior && prior.hash.toLowerCase() === original.toLowerCase() &&
      prior.blockNumber === null && isAddressEqual(prior.from, call.from) &&
      Number.isSafeInteger(prior.nonce) && prior.nonce >= 0 && prior.nonce === tx.nonce;
    if (!sameNonce) {
      if (!supplied) return;
      // Only a user-confirmed successful call can recover a dropped original.
      if (prior || receipt.status !== 'success') {
        throw new BridgeError('Check the original transaction and its replacement in your wallet.');
      }
    }
  }
  return receipt;
}
