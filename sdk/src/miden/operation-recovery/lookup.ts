import type { MidenClient, RpcClient } from '@miden-sdk/miden-sdk';
import type { GuardianHttpClient } from '@openzeppelin/guardian-client';
import { sessionSignal } from '../../lifetime.ts';
import { isNetworkUnavailable } from '../account/verify.ts';
import type { AccountObserver } from '../account/observer.ts';
import type { MidenNetworkName } from '../network.ts';
import { recordScope } from '../deployment.ts';
import { accountId, assetId } from '../address.ts';
import { validateAmount } from '../amount.ts';
import { PilotError } from '../errors.ts';
import { findPrivateClaim, relayPrivateNote } from '../notes/private.ts';
import type { PrivateFungibleNoteFile, PrivateNonFungibleNoteFile } from '../notes/types.ts';
import { isSwapCreation } from '../swaps/maker.ts';
import type { TransactionLifecycle } from '../transactions/lifecycle.ts';
import { readOperationDelta } from './chain.ts';
import { readOperationHandle } from './handle.ts';
import { privateNoteFile } from './private-note.ts';
import { readPrivateSendFile } from './private-receipt.ts';
import { publicPaymentOutput } from './public-output.ts';
import type {
  PrivateSendReceipt, PrivateSendReceiptOptions, PublicPaymentOutput, PublicPaymentOutputOptions,
} from './receipts.ts';
import type { OperationHandle, OperationStatus } from './types.ts';

type PrivateNoteOptions = { nonce: number; noteId: string; signal?: AbortSignal };

type LookupServices = Pick<AccountObserver<unknown>, 'read'> & {
  network: MidenNetworkName;
  accountId: string;
  guardianCommitment: string;
  tokenId: string;
  signal: AbortSignal;
  guardian: GuardianHttpClient;
  rpc: RpcClient;
  notes: Pick<MidenClient['notes'], 'sendPrivate'>;
  transactions: Pick<TransactionLifecycle, 'status' | 'privateReceipt'>;
  check(signal?: AbortSignal): void;
};

/** Bind each portable record to this account before scheduling its authenticated read.
 * The transaction lifecycle reconciles evidence with any attempt still held in memory.
 */
export class OperationRecovery {
  readonly #io: LookupServices;

  constructor(services: LookupServices) {
    this.#io = services;
  }

  async status(saved: OperationHandle): Promise<OperationStatus> {
    this.#io.check();
    const operation = this.#readOperation(saved);
    try { return await this.#io.read(() => this.#io.transactions.status(operation)); }
    catch (error) {
      this.#io.check();
      // A temporary outage is inconclusive evidence. Keep the original poll alive without authorizing any action.
      if (isNetworkUnavailable(error)) return { status: 'unknown' };
      throw error;
    }
  }

  async publicOutput({
    operation: saved, txId, recipientId, faucetId, amount, signal: caller,
  }: PublicPaymentOutputOptions): Promise<PublicPaymentOutput | null> {
    const signal = sessionSignal(this.#io.signal, caller);
    const check = () => this.#io.check(signal);
    check();
    const operation = this.#readOperation(saved);
    if (typeof txId !== 'string' || txId.length !== 66 || !/^0x[0-9a-f]{64}$/i.test(txId)) {
      throw new PilotError('Supply the original Miden transaction ID.');
    }
    const terms = { recipientId: accountId(recipientId, this.#io.network), faucetId: assetId(faucetId, this.#io.network), amount: validateAmount(amount) };
    if (operation.txId !== txId.toLowerCase() || operation.txExpiresAt === undefined) return null;
    return this.#io.read(() =>
      publicPaymentOutput(this.#io.guardian, this.#io.rpc, operation, terms, this.#io.tokenId, check), signal);
  }

  async privateReceipt({ operation: saved, file: backup, signal: caller }: PrivateSendReceiptOptions): Promise<PrivateSendReceipt | null> {
    const signal = sessionSignal(this.#io.signal, caller);
    const check = () => this.#io.check(signal);
    check();
    const operation = this.#readOperation(saved);
    const file = readPrivateSendFile(backup, operation);
    return this.#io.read(() => this.#io.transactions.privateReceipt(operation, file, this.#io.tokenId, check), signal);
  }

  privateNoteFile(options: PrivateNoteOptions) { return this.#privateNote(options, file => file); }

  async deliverPrivateNote(options: PrivateNoteOptions): Promise<boolean> {
    return await this.#privateNote(options, (file, check) => relayPrivateNote(this.#io.notes, this.#io.rpc, file, check)) ?? false;
  }

  async isPrivateNoteClaimed(options: PrivateNoteOptions): Promise<boolean> {
    return await this.#privateNote(options, (file, check) => findPrivateClaim(this.#io.rpc, file, check)) ?? false;
  }

  /** Read Guardian's copy of a sent payment and use it in the same turn of the read queue. */
  async #privateNote<T>({ nonce, noteId, signal: caller }: PrivateNoteOptions,
    use: (file: PrivateFungibleNoteFile | PrivateNonFungibleNoteFile, check: () => void) => T | Promise<T>): Promise<T | null> {
    const signal = sessionSignal(this.#io.signal, caller);
    const check = () => this.#io.check(signal);
    check();
    if (!Number.isSafeInteger(nonce) || nonce < 1 || typeof noteId !== 'string' || !/^0x[0-9a-f]{64}$/i.test(noteId)) {
      throw new PilotError('Supply the nonce and note ID of the private payment.');
    }
    return this.#io.read(async () => {
      check();
      const file = await privateNoteFile(this.#io.guardian, this.#io.accountId, nonce, noteId.toLowerCase());
      check();
      return file && use(Object.freeze({ ...file, ...recordScope(this.#io.network) }), check);
    }, signal);
  }

  async verifySwapCreation(saved: OperationHandle, noteId: string): Promise<boolean> {
    this.#io.check();
    const operation = this.#readOperation(saved);
    if (typeof noteId !== 'string' || !/^0x[0-9a-f]{64}$/i.test(noteId)) throw new PilotError('Supply the original swap note ID.');
    return this.#io.read(async () => (await readOperationDelta(this.#io.guardian, operation, (delta, summary, proposalId) =>
      delta.status.status === 'canonical' && proposalId === operation.proposalId &&
      isSwapCreation(summary, this.#io.accountId, noteId.toLowerCase(), this.#io.tokenId))) === true);
  }

  #readOperation(saved: OperationHandle): OperationHandle {
    return readOperationHandle(saved, this.#io.accountId, this.#io.guardianCommitment, this.#io.network);
  }
}
