import { useEffect, useRef, useState } from 'react';
import { BridgeError, directArc, fundingRoute, type FundingAction, type FundingRecord, type FundingRoute } from '@gotty/bridge';
import type { HistoryEntry, MidenSession, ProvingMode } from '@gotty/miden';
import { isHex, parseUnits } from 'viem';
import { describeError } from '../ui/shared.tsx';
import { FundingAccessRequired } from './external-wallet.ts';
import { fundingWallet } from './dynamic-wallet.ts';
import { withFundingPrompt } from './locks.ts';
import { sameTransfer } from './transfer-record.ts';
import type { FundingWallet } from './wallet-preparation.ts';
import {
  archiveFunding, finishFunding, fundingKey, fundingStorageWarning, hasFunding, requireCurrent, restoreFunding,
  saveFunding, submitFunding,
} from './transfer-journal.ts';
import {
  providerFor, readFundingStatus, reopenClaim, trackFunding, withClaimHistory, type FundingStatus, type FundingView,
} from './transfer-recovery.ts';

export type FundingOptions = {
  wallet: MidenSession<ProvingMode>;
  binding: FundingWallet;
  balance: bigint;
  open: boolean;
  paused: boolean;
  history?: readonly HistoryEntry[];
  close: () => void;
  clearError: () => void;
  claim: (noteId: string, amount: bigint, faucetId: string, showError: (message: string) => void) => void;
};

export type GasReview = { fee: bigint; finish: (approved: boolean) => void };
type FailureContext = { submission?: FundingRecord; hashRecovery?: boolean };
type FundingFailure = FailureContext & { message: string; access?: FundingAccessRequired; claimNoteId?: string };

function sourceAmount(input: string, route: FundingRoute) {
  const decimals = route.provider === 'agglayer' ? route.destinationDecimals : route.decimals;
  const value = input.trim();
  if (!/^\d{1,78}(\.\d+)?$/.test(value) || (value.split('.')[1]?.length ?? 0) > decimals) {
    throw new BridgeError(`Enter an amount with at most ${decimals} decimal places.`);
  }
  const amount = parseUnits(value, route.decimals);
  if (!amount) throw new BridgeError('Enter an amount greater than zero.');
  return amount;
}

function isDepositReview(step?: FundingStatus['step']) {
  return step === 'disable' || step === 'approve' || step === 'deposit' || step === 'reset';
}

function hasExpiringQuote(status: FundingStatus) {
  if (!isDepositReview(status.step)) return false;
  const route = fundingRoute(status.transfer.route);
  return route.provider === 'epoch' || (route.provider === 'xreserve' && route.id !== directArc.id);
}

export function useFundingTransfer({ wallet, binding, balance, open, paused, history, close, clearError, claim }: FundingOptions) {
  const sender = binding.selected.address;
  const key = fundingKey(sender, wallet.id);
  const [selection, select] = useState<string>(directArc.id);
  const [{ status: tracked, unreadable, archived = [], checkError }, setView] = useState<FundingView>({});
  const [failure, setFailure] = useState<FundingFailure>();
  const [busy, setBusy] = useState('');
  const [gas, setGas] = useState<GasReview>();
  const [revision, setRevision] = useState(0);
  const running = useRef<AbortController | null>(null);
  useEffect(() => () => running.current?.abort(), []);
  const refresh = () => setRevision(n => n + 1);
  const pending = hasFunding(key);

  const status = withClaimHistory(tracked, history);
  const transfer = status?.transfer;
  const route = fundingRoute(transfer?.route ?? selection);
  const feeMissing = route.faucetId !== wallet.tokenId && balance === 0n;

  const step = status?.step;
  const editable = isDepositReview(step) || step === 'expired';
  const terminal = step === 'claimed' || step === 'reverted' || step === 'refunded' || step === 'settled';
  // An unresolved deposit can be set aside without paying for a withdrawal or clearing a missing wallet reply.
  const archiveTarget = status && !editable && !terminal ? status : unreadable;

  // Storage can change while polling is paused for another review.
  useEffect(() => {
    function onStorage(event: StorageEvent) {
      if (event.key === null || event.key === key) {
        setView({});
        setFailure(undefined);
      } else if (!event.key.startsWith(key + '/')) return;
      refresh();
    }
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [key]);

  useEffect(() => {
    if (busy || paused) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([wallet.signal, controller.signal]);
    let timer: number | undefined;
    async function read() {
      const view = await readFundingStatus(sender, wallet, signal);
      if (signal.aborted || running.current) return;
      setView(view);
      const { status } = view;
      const step = status?.step;
      if (status) {
        setFailure(previous => {
          // A hash error only applies while the provider offers the recovery form.
          if (previous?.hashRecovery && !status.recoverHash) return undefined;
          if (!previous?.submission || step === 'pending' || step === 'unverified') return previous;
          // An expired quote can change the step without resolving a lost wallet reply.
          return sameTransfer(previous.submission, status.transfer) ? previous : undefined;
        });
      }
      // Recheck time-limited quotes while visible and on reopen. A read never
      // prompts the wallet, and submission still checks the deadline itself.
      const repeat = (step && ['pending', 'claiming', 'allocate', 'resumeRecovery'].includes(step)) ||
        (open && status && hasExpiringQuote(status));
      if (repeat || (view.checkError && view.unreadable === undefined)) {
        timer = window.setTimeout(() => void read(), 6_000);
      }
    }
    void read();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [sender, key, wallet, revision, paused, busy, open]);

  function clearFailure() {
    setFailure(undefined);
    clearError();
  }

  async function run(label: string, action: (signal: AbortSignal) => Promise<void>,
    { fallback = 'Could not complete the request. Check the original transaction in your wallet.', ...context }:
      FailureContext & { fallback?: string } = {}) {
    if (running.current || paused) return;
    const controller = new AbortController();
    running.current = controller;
    const signal = AbortSignal.any([controller.signal, wallet.signal]);
    setBusy(label);
    clearFailure();
    try {
      signal.throwIfAborted();
      await action(signal);
    } catch (reason) {
      if (signal.aborted) return;
      let message = fundingStorageWarning(reason);
      if (message && context.submission) message += ' If your wallet opened, check the original request before continuing.';
      setFailure({
        message: message ?? (reason instanceof BridgeError ? reason.message : describeError(reason, fallback)),
        access: reason instanceof FundingAccessRequired ? reason : undefined,
        ...context,
      });
    } finally {
      running.current = null;
      if (!signal.aborted) { setBusy(''); refresh(); }
    }
  }

  function review(amount: string) {
    void run('Checking the route…', async signal => {
      if (wallet.tokenId !== directArc.faucetId || feeMissing) throw new BridgeError('Fund this Testnet account with USDCx first.');
      const input = { route: route.id, sender, recipient: wallet.id, amount: sourceAmount(amount, route) };
      const provider = await providerFor(route.id);
      const draft = await provider.quote(input, signal);
      const next = await provider.check(draft, signal);
      signal.throwIfAborted();
      if (!isDepositReview(next.step)) throw new BridgeError(next.message);
      const saved = await saveFunding(key, next.transfer, null, signal);
      signal.throwIfAborted();
      setView({ status: { ...next, raw: saved.raw } });
    }, { fallback: 'Could not check the funding route. Check your connection and review the deposit again.' });
  }

  function submit(action: FundingAction) {
    if (!status || action !== status.step) return;
    const original = status.transfer;
    const label = action === 'allocate' ? 'Submitting to Epoch…' : action === 'resumeRecovery' ? 'Checking the lock…' :
      'Check your wallet. If the request closed without a reply, reload this tab and check the saved deposit. Do not send it again.';
    void run(label, async signal => {
      const confirmGas = (fee: bigint) => new Promise<void>((resolve, reject) => {
        signal.throwIfAborted();
        const cancel = () => finish(false);
        function finish(approved: boolean) {
          signal.removeEventListener('abort', cancel);
          setGas(undefined);
          if (approved) resolve();
          else reject(new BridgeError('Wallet request canceled.'));
        }
        signal.addEventListener('abort', cancel, { once: true });
        setGas({ fee, finish });
      });
      const provider = await providerFor(original.route);
      await submitFunding(key, status, provider, action, {
        ...fundingWallet(binding, route, BigInt(original.amount), confirmGas), signal,
      }, saved => {
        if (signal.aborted) return;
        // A definite refusal restores the draft. Otherwise show the saved
        // attempt immediately, even when the next network read stalls.
        setView({ status: sameTransfer(saved.transfer, original) ? { ...status, raw: saved.raw } :
          { ...saved, step: 'pending', ...provider.evidence(saved.transfer), message: 'Checking your transaction…' } });
      });
    }, { submission: original });
  }

  function recover(hash: string) {
    if (!status) return;
    void run('Checking transaction…', async signal => {
      const normalized = hash.toLowerCase();
      if (!isHex(normalized)) throw new BridgeError('Enter the confirmed transaction hash.');
      const checked = await trackFunding(wallet, status, signal, normalized);
      signal.throwIfAborted();
      setView({ status: checked });
    }, { hashRecovery: true });
  }

  function reviewClaim() {
    if (!transfer || !status?.noteId) return;
    const { noteId } = status;
    const review = () => {
      setFailure(undefined);
      claim(noteId, BigInt(transfer.output), route.faucetId, message => setFailure({ message, claimNoteId: noteId }));
    };
    if (status.step === 'delivered') review();
    else if (status.step === 'retryClaim') {
      void run('Checking the previous claim…', async signal => {
        await reopenClaim(wallet, status, noteId, signal);
        review();
      }, { fallback: 'Could not verify the previous claim and deposit. Check status before reviewing a new claim.' });
    }
  }

  function finish() {
    if (!status) return;
    void run('Updating…', async signal => {
      await finishFunding(key, status, signal);
      signal.throwIfAborted();
      setView({});
      select(route.id);
      if (!editable) close();
    });
  }

  function archive() {
    if (archiveTarget === undefined) return;
    void run('Archiving…', async signal => {
      await archiveFunding(key, archiveTarget, signal);
      signal.throwIfAborted();
      setView({});
    });
  }

  const access = failure?.access;
  // Preparation can finish after a different tab archives or replaces the note.
  const message = failure?.claimNoteId && failure.claimNoteId !== status?.noteId ? undefined : failure?.message;
  return {
    route, status, pending, feeMissing, editable, terminal, gas, busy, disabled: Boolean(busy || paused),
    checkError, failure: message, archiveTarget, archived,
    review, submit, recover, reviewClaim, finish, archive,
    selectRoute(id: string) { select(id); clearFailure(); },
    check() {
      if (!failure?.submission || (transfer && sameTransfer(failure.submission, transfer))) clearFailure();
      refresh();
    },
    restore(item: typeof archived[number]) {
      void run('Resuming deposit…', signal => restoreFunding(sender, wallet.id, item, signal));
    },
    requestAccess: access && status && (() => void run('Checking wallet access…', signal =>
      withFundingPrompt(key, () => {
        requireCurrent(key, status);
        return access.requestAccess(signal);
      }))),
  };
}
