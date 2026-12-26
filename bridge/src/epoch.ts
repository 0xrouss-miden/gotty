import type { Hex } from 'viem';
import { ArcRequestDeclined, BridgeError, isHash } from './arc.ts';
import { validateRecipient } from './delivery.ts';
import { dispatchPrepared } from './dispatch.ts';
import { epochChain, walletCall } from './epoch/chain.ts';
import {
  actions, compact, epochApi, epochRoutes, now, parse, quoteDeadline, update, type EpochRecord,
} from './epoch/intent.ts';
import type { FundingProvider, FundingRecord, FundingServices, ProviderStatus } from './funding.ts';

export { epochRoutes };

const date = (seconds: number) => new Date(seconds * 1000).toISOString();

function status(t: EpochRecord, step: ProviderStatus['step'], message: string, extra?: Partial<ProviderStatus>): ProviderStatus {
  const { reset, approve, deposit, recover, withdraw, expires, claimHash } = t.state;
  return {
    transfer: t, step, message, sourceHash: deposit?.hash, approvalHash: approve?.hash ?? reset?.hash,
    details: [
      { label: 'Epoch fee', value: 'Included in the payout. Sepolia gas is separate.' },
      { label: 'Compact spender', value: compact },
      { label: deposit ? 'Intent expires' : 'Quote expires', value: date(deposit ? expires : quoteDeadline(t)) },
      ...(deposit ? [{ label: 'Epoch claim hash', value: claimHash }] : []),
      ...(recover?.hash ? [{ label: 'Recovery transaction', value: recover.hash }] : []),
      ...(withdraw?.hash ? [{ label: 'Refund transaction', value: withdraw.hash }] : []),
    ],
    ...extra,
  };
}

export function createEpochProvider(services: FundingServices = {}): FundingProvider {
  const api = epochApi(services.fetch ?? fetch);
  const chain = epochChain(services);

  async function inspect(t: EpochRecord, signal: AbortSignal, recoveredHash?: Hex) {
    signal.throwIfAborted();
    const latest = actions.filter(action => t.state[action]).at(-1);
    if (recoveredHash !== undefined && (!latest || t.state[latest]?.hash || !isHash(recoveredHash))) {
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
      if (!receipt) return status(t, 'pending', 'Check the original Sepolia transaction. Do not send it again.',
        { recoverHash: !attempt.hash });
      if (!attempt.hash) {
        const saved = update(t, { [latest]: { ...attempt, hash: receipt.transactionHash } });
        return status(saved, 'pending', 'Found the original Sepolia transaction. Check it again after saving.');
      }
      if (receipt.status === 'reverted') {
        // A reverted recovery call leaves the original deposit in place.
        if (latest !== 'recover' && latest !== 'withdraw') {
          return status(t, 'reverted', `The Epoch ${latest} transaction reverted on Sepolia.`);
        }
        recoveryReverted = true;
      } else if (latest === 'withdraw') return status(t, 'refunded', 'The original wallet received the Sepolia refund.');
    }

    const { deposit, allocation, recover, expires } = t.state;
    const amount = BigInt(t.amount);
    if (!deposit) {
      if (now() >= quoteDeadline(t)) return status(t, 'expired', 'Request a fresh Epoch quote before depositing.');
      const [lock, allowance] = await Promise.all([chain.lock(t), chain.allowance(t)]);
      if (lock.status !== 0 || lock.balance !== 0n) {
        return status(t, 'pending', 'This token already has a Compact balance or withdrawal. Check the original lock first.');
      }
      if (allowance >= amount) return status(t, 'deposit', 'Deposit the reviewed tokens and register the minimum payout with The Compact.');
      if (latest === 'approve' || (latest === 'reset' && allowance !== 0n)) {
        return status(t, 'pending', 'The confirmed transaction did not establish the expected allowance. Check the token approval.');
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
      if (midenTxId && lock.balance === 0n) return status(t, 'settled', 'Epoch reports settlement. Verify the payment in your Miden account.', { midenTxId });
      if (lock.balance === 0n) return status(t, 'pending', 'Waiting for Epoch to confirm the Miden transaction.');
    }
    if (lock.balance !== amount) {
      return status(t, 'pending', 'The Compact balance does not match this deposit. Check the original Epoch intent.');
    }
    if (!await chain.registered(t, lock.blockNumber)) throw new BridgeError('The Epoch commitment is not registered.');
    if (lock.timestamp < BigInt(expires)) {
      if (allocation || recover || lock.status !== 0 || now() >= expires) {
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
    const result = await inspect(parse(saved, saved), signal, recoveredHash);
    signal.throwIfAborted();
    return result;
  }

  return {
    routes: epochRoutes, parse, check,
    async quote(input, signal) {
      signal.throwIfAborted();
      await chain.network();
      const quote = await api.quote(input, signal);
      signal.throwIfAborted();
      return quote;
    },
    async submit(saved, action, options) {
      const t = parse(saved, saved);
      const { signal, save } = options;
      if ((action !== 'allocate' && !actions.includes(action)) || (await check(t, signal)).step !== action) {
        throw new BridgeError('Check this Epoch transfer before continuing.');
      }

      if (action === 'allocate') {
        // The exact on-chain intent is already registered. Never submit twice,
        // including after timeouts or a response lost between tabs.
        const pending = update(t, { allocation: true });
        await save(pending, t);
        if (signal.aborted || now() >= t.state.expires) {
          await save(t, pending);
          signal.throwIfAborted();
          throw new BridgeError('The Epoch intent expired.');
        }
        await api.allocate(pending, signal);
        signal.throwIfAborted();
        return pending;
      }

      const funding = action === 'reset' || action === 'approve' || action === 'deposit';
      if (funding) {
        await validateRecipient(t.recipient);
        await api.verify(t, signal);
      }
      signal.throwIfAborted();
      const call = Object.freeze(walletCall(t, action));
      await options.prepareWallet(t.sender, signal, call);
      signal.throwIfAborted();
      const afterBlock = await chain.simulate(t, action, call);
      if ((await check(t, signal)).step !== action) throw new BridgeError('The Epoch action changed. Review it again.');
      return dispatchPrepared(t, call, {
        signal, save,
        async send(...args) {
          // A slow storage lock may have taken the last seconds of the quote.
          if (funding && now() >= quoteDeadline(t)) throw new ArcRequestDeclined('The Epoch quote expired.');
          return options.send(...args);
        },
      }, hash => update(t, { [action]: { afterBlock, ...(hash && { hash }) } }));
    },
  };
}
