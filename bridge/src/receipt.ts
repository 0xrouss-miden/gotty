import { isAddressEqual, type Address, type Hex, type Transaction, type TransactionReceipt } from 'viem';
import { BridgeError, isHash } from './arc.ts';
import type { FundingCall } from './funding.ts';

/** A reverted call can close tracking too. Apply the same identity checks to
 * persisted, discovered and user-supplied hashes before inspecting the result. */
export function verifySourceCall(provider: string, call: FundingCall, hash: Hex, after: bigint,
  receipt: TransactionReceipt, tx: Transaction) {
  if (receipt.blockNumber <= after || !isHash(receipt.blockHash) || tx.blockNumber !== receipt.blockNumber ||
      tx.blockHash !== receipt.blockHash || receipt.transactionHash.toLowerCase() !== hash.toLowerCase() ||
      tx.hash.toLowerCase() !== hash.toLowerCase() || tx.value !== call.value || tx.input.toLowerCase() !== call.data.toLowerCase() ||
      !tx.to || !receipt.to || !isAddressEqual(tx.to, call.to) || !isAddressEqual(receipt.to, call.to) ||
      !isAddressEqual(tx.from, call.from) || !isAddressEqual(receipt.from, call.from) ||
      (receipt.status !== 'success' && receipt.status !== 'reverted')) {
    throw new BridgeError('This transaction does not match the reviewed ' + provider + ' call.');
  }
}

export function logsAt(receipt: TransactionReceipt, address: Address) {
  return receipt.logs.filter(log => !log.removed && isAddressEqual(address, log.address) &&
    log.transactionHash.toLowerCase() === receipt.transactionHash.toLowerCase() && log.blockNumber === receipt.blockNumber);
}
