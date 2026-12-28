import type { Hex } from 'viem';
import { WalletRequestDeclinedError, BridgeError } from '../../core/errors.ts';
import { isTransactionHash } from '../../core/validation.ts';
import { validateRecipient } from '../../miden/recipient.ts';
import { captureSubmission, dispatchPrepared } from '../../core/dispatch.ts';
import { captureFetch } from '../../core/services.ts';
import { transferHashes } from '../../core/source-receipt.ts';
import { epochChain, walletCall } from './chain.ts';
import {
  actions, compact, epochApi, epochRoutes, parse, quoteDeadline, reviewWindow, update, type EpochRecord,
} from './intent.ts';
import type { FundingProvider, FundingRecord, FundingServices, ProviderStatus } from '../../core/types.ts';

export { epochRoutes };

const date = (seconds: number) => new Date(seconds * 1000).toISOString();

function evidenceFor(t: EpochRecord) {
  const { reset, approve, deposit, recover, withdraw, expires, claimHash } = t.state;
  return {
    ...transferHashes(deposit?.hash, (approve ?? reset)?.hash),
    details: [
      { label: 'Epoch fee', value: 'Included in the payout. Sepolia gas is separate.' },
      { label: 'Compact spender', value: compact },
      ...(t.state.disable?.hash ? [{ label: 'Cancel withdrawal transaction', value: t.state.disable.hash }] : []),
      { label: deposit ? 'Intent expires' : 'Quote expires', value: date(deposit ? expires : quoteDeadline(t)) },
      ...(deposit ? [{ label: 'Epoch claim hash', value: claimHash }] : []),
      ...(recover?.hash ? [{ label: 'Recovery transaction', value: recover.hash }] : []),
      ...(withdraw?.hash ? [{ label: 'Refund transaction', value: withdraw.hash }] : []),
    ],
  };
}

function status(t: EpochRecord, step: Exclude<ProviderStatus['step'], 'settled' | 'delivered'>,
  message: string, extra?: Pick<ProviderStatus, 'recoverHash'>): ProviderStatus {
  return { transfer: t, ...evidenceFor(t), step, message, ...extra };
}

export function createEpochProvider(services: FundingServices = {}): FundingProvider {
  const api = epochApi(captureFetch(services) ?? fetch);
  const chain = epochChain(services);

  async function inspect(t: EpochRecord, signal: AbortSignal, timing: ReturnType<typeof reviewWindow>,
    recoveredHash?: Hex): Promise<ProviderStatus> {
    signal.throwIfAborted();
    const latest = actions.filter(action => t.state[action]).at(-1);
    if (recoveredHash !== undefined && (!latest || !isTransactionHash(recoveredHash))) {
      throw new BridgeError('Enter the missing Sepolia transaction hash.');
    }
    await chain.network();
    signal.throwIfAborted();
    let recoveryReverted = false;
    if (latest) {
      // A recovery attempt never replaces the deposit evidence.
      if (t.state.deposit && latest !== 'deposit' && (await chain.receipt(t, 'deposit'))?.status !== 'success') {
        throw new BridgeError('Check the original Epoch deposit before recovering it.');
      }
      const attempt = t.state[latest]!;
      const receipt = await chain.receipt(t, latest, recoveredHash);
      if (!receipt) {
        // The user may have reloaded with a prompt still open and then canceled
        // it in the wallet. Do not allow this path to forget a deposit.
        if ((latest === 'recover' || latest === 'withdraw') && await chain.missing(attempt.hash)) {
          const lock = await chain.lock(t);
          if (lock.blockNumber > BigInt(attempt.afterBlock) && lock.timestamp >= BigInt(t.state.expires) &&
              lock.balance === BigInt(t.amount) && await chain.registered(t, lock.blockNumber)) {
            return status(t, 'resumeRecovery',
              'Check the missing withdrawal request in your wallet. Only clear it if you confirmed cancellation. The deposit stays saved.',
              { recoverHash: true });
          }
        }
        return status(t, 'pending', 'Check the original Sepolia transaction. Do not send it again.', { recoverHash: true });
      }
      if (receipt.transactionHash.toLowerCase() !== attempt.hash?.toLowerCase()) {
        const saved = update(t, { [latest]: { ...attempt, hash: receipt.transactionHash } });
        return status(saved, 'pending', 'Found the original Sepolia transaction. Check it again after saving.');
      }
      if (receipt.status === 'reverted') {
        // A reverted recovery call leaves the original deposit in place.
        if (latest !== 'recover' && latest !== 'withdraw' && latest !== 'disable') {
          return status(t, 'reverted', `The Epoch ${latest} transaction reverted on Sepolia.`);
        }
        recoveryReverted = true;
      } else if (latest === 'withdraw') return status(t, 'refunded', 'The original wallet received the Sepolia refund.');
    }

    const { deposit, allocation, recover, expires } = t.state;
    const amount = BigInt(t.amount);
    if (!deposit) {
      if (!timing.active()) return status(t, 'expired', 'Request a fresh Epoch quote before depositing.');
      const [lock, allowance] = await Promise.all([chain.lock(t), chain.allowance(t)]);
      timing.observe(lock);
      if (!timing.active()) return status(t, 'expired', 'Request a fresh Epoch quote before depositing.');
      if (lock.balance !== 0n) {
        return status(t, 'pending', 'This token already has a Compact balance. Check the original lock first.');
      }
      if (lock.status === 1 || lock.status === 2) {
        // A refund can leave the empty lock in withdrawal mode. Never cancel
        // it automatically or reorder an approval already in this record.
        if (latest === 'approve' || latest === 'reset') {
          return status(t, 'expired', 'The withdrawal status changed after approval. Review a new quote.');
        }
        if (latest === 'disable' && !recoveryReverted) {
          return status(t, 'pending', 'Waiting for Sepolia to confirm that the empty lock has left withdrawal mode.');
        }
        return status(t, 'disable', recoveryReverted ? 'Cancellation reverted. Review cancelling the empty withdrawal again.'
          : 'Cancel the withdrawal on this empty Compact lock before making a new deposit. Sepolia gas applies.');
      }
      if (allowance >= amount) return status(t, 'deposit', 'Deposit the reviewed tokens and register the minimum payout with The Compact.');
      if (latest === 'approve' || (latest === 'reset' && allowance !== 0n)) {
        return status(t, 'expired', 'The confirmed allowance is too low. Review the amount again.');
      }
      return allowance === 0n
        ? status(t, 'approve', 'Approve the exact Sepolia amount for The Compact.')
        : status(t, 'reset', 'Reset the partial Compact allowance to zero before approving the exact amount.');
    }

    signal.throwIfAborted();
    const lock = await chain.lock(t);
    if (allocation && (lock.balance === 0n || lock.timestamp < BigInt(expires))) {
      // Even if /compact lost its response, the nonce was saved before deposit.
      const midenTxId = await api.settlement(t, signal).catch(() => undefined);
      signal.throwIfAborted();
      if (midenTxId && lock.balance === 0n) return { transfer: t, ...evidenceFor(t), step: 'settled', midenTxId,
        message: 'Epoch reports settlement. Verify the payment in your Miden account.' };
      if (lock.balance === 0n) return status(t, 'pending', 'Waiting for Epoch to confirm the Miden transaction.');
    }
    if (lock.balance !== amount) {
      return status(t, 'pending', 'The Compact balance does not match this deposit. Check the original Epoch intent.');
    }
    if (!await chain.registered(t, lock.blockNumber)) throw new BridgeError('The Epoch commitment is not registered.');
    if (lock.timestamp < BigInt(expires)) {
      timing.observe(lock);
      if (allocation || recover || lock.status !== 0 || !timing.active()) {
        return status(t, 'pending', 'Awaiting the original Epoch intent. Recovery depends on expiry and the remaining locked balance.');
      }
      return status(t, 'allocate', 'Submit this registered deposit to the Epoch solver. No new wallet signature is required.');
    }
    // A provider outage must not prevent recovery of a previously registered lock.
    if (lock.status === 0) {
      return (recover && !recoveryReverted) || t.state.withdraw
        ? status(t, 'pending', 'Check the original recovery transaction and Compact withdrawal status.')
        : status(t, 'recover', recoveryReverted ? 'Recovery reverted. Review starting the withdrawal delay again.'
          : 'The Epoch intent expired. Start the Compact withdrawal delay for this token.');
    }
    if (lock.status === 1 || lock.readyAt > lock.timestamp) {
      return status(t, 'pending', `The Compact withdrawal is pending until ${date(Number(lock.readyAt))}.`);
    }
    return status(t, 'withdraw', recoveryReverted ? 'Withdrawal reverted. Review withdrawing to the original wallet again.'
      : 'Withdraw the locked amount back to the original Sepolia wallet.');
  }

  async function check(saved: FundingRecord, signal: AbortSignal, recoveredHash?: Hex) {
    const t = parse(saved, saved);
    const result = await inspect(t, signal, reviewWindow(t), recoveredHash);
    signal.throwIfAborted();
    return result;
  }

  return {
    routes: epochRoutes, parse, check,
    evidence(saved) {
      const t = parse(saved, saved);
      return { depositAttempted: !!t.state.deposit, ...evidenceFor(t) };
    },
    async quote(input, signal) {
      signal.throwIfAborted();
      const request = { ...input };
      await chain.network();
      signal.throwIfAborted();
      const quote = await api.quote(request, signal, chain.timestamp);
      signal.throwIfAborted();
      return quote;
    },
    async submit(saved, action, options) {
      const t = parse(saved, saved);
      const { signal, prepareWallet, save, send } = captureSubmission(options);
      const timing = reviewWindow(t);
      async function currentStep() {
        const { step } = await inspect(t, signal, timing);
        signal.throwIfAborted();
        return step;
      }
      if ((action !== 'allocate' && action !== 'resumeRecovery' && !actions.includes(action)) || await currentStep() !== action) {
        throw new BridgeError('Check this Epoch transfer before continuing.');
      }

      if (action === 'allocate' || action === 'resumeRecovery') {
        const next = action === 'allocate'
          ? update(t, { allocation: true })
          : update(t, t.state.withdraw ? { withdraw: undefined } : { recover: undefined });
        await save(next, t);
        try {
          // Only the original record can reveal a late refund transaction
          // or a changed lock before the first allocation request.
          const current = await currentStep();
          signal.throwIfAborted();
          if (action === 'allocate' && !timing.active()) throw new BridgeError('The Epoch intent expired.');
          if (current !== action) throw new BridgeError('Recheck the Epoch lock before continuing.');
        } catch (error) {
          await save(t, next);
          throw error;
        }
        // A lost solver response must keep the allocation marker. Clearing a
        // canceled refund only enables a new review, never a wallet request.
        if (action === 'allocate') await api.allocate(next, signal);
        signal.throwIfAborted();
        return next;
      }

      const funding = action === 'disable' || action === 'reset' || action === 'approve' || action === 'deposit';
      if (funding) {
        await validateRecipient(t.recipient);
        await api.verify(t, signal);
      }
      // Refunds must remain available after the quote expires.
      function checkDeadline() {
        if (funding && !timing.active()) throw new WalletRequestDeclinedError('The Epoch quote expired.');
      }
      signal.throwIfAborted();
      checkDeadline();
      const call = Object.freeze(walletCall(t, action));
      await prepareWallet(t.sender, signal, call, checkDeadline);
      signal.throwIfAborted();
      checkDeadline();
      if (funding) await chain.requireBalance(t);
      const afterBlock = await chain.simulate(t, action, call);
      if (await currentStep() !== action) throw new BridgeError('The Epoch action changed. Review it again.');
      return dispatchPrepared(t, call, {
        signal, save, send, checkDeadline,
        async recheck() {
          // Other intents can change the shared Compact lock while we wait for storage.
          const [current] = await Promise.all([currentStep(), funding && chain.requireBalance(t)]);
          if (current !== action) throw new BridgeError('Recheck the Epoch lock before continuing.');
        },
      }, hash => update(t, { [action]: { afterBlock, ...(hash && { hash }) } }));
    },
  };
}
