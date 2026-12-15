import { lazy, Suspense, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { connectMiden, midenTestnet } from '@gotty/miden';
import type { AccountSnapshot, EvmWallet, FungibleAmount, MidenSession, OperationHandle, OperationStatus, PrivateFungibleClaimDisclosure, PrivateFungibleClaimReview, PrivateFungibleSendDisclosure, PrivateFungibleSendReview, PrivateNonFungibleClaimDisclosure, PrivateNonFungibleClaimReview, PrivateNonFungibleSendDisclosure, PrivateNonFungibleSendReview, PrivateNoteDisclosure, ProvingMode, Receipt, Review, Snapshot, SwapAsset, SwapFillDisclosure, SwapFillReview, SwapOfferDisclosure, SwapOfferFiles, SwapOfferReview } from '@gotty/miden';
import { formatAmount, parseAmount } from '@gotty/miden/miden/amount';
import { ApprovalPublicationError, GuardianSessionEndedError, WalletRequestError } from '@gotty/miden/miden/errors';
import { createPaymentJournal } from '@gotty/miden/dapp';
import { ProverDetails, ProvingChoice } from './Proving';
import { PaymentCheckout } from './PaymentCheckout';
import { FungibleSendForm, PrivateSendConsent, PrivateSendRecovery, PrivateSendTerms } from './FungibleSend';
import { sameSendAssets, saveSendBackup, type SendAssets, type SendBackup, type SendFile } from './fungibleSendBackup';
import { FungibleClaimForm, PrivateAssetClaimConsent, PrivateAssetClaimTerms } from './FungibleClaim';
import { NonFungibleClaimForm, type PieceClaimInput } from './NonFungibleClaim';
import { mergeOperationHandle, parseOperationHandle } from '@gotty/miden/operations';
import { FungibleClaimStatus, mergeClaimHandle, readClaimHandles, saveClaimHandles } from './FungibleClaimStatus';
import { PendingUpdate, signingClosed } from './ApprovalWindow';
import { CandidateRecovery } from './CandidateRecovery';
import { RecallablePayments } from './RecallablePayments';
import { createRecallJournal, type RecallJournal } from './recallablePaymentRecord';
import { DownloadOperationHandle } from './DownloadOperationHandle';
import { AssetAmount, SwapConsent, SwapOfferForm, SwapReviewTerms } from './SwapFill';
import { MakerConsent, MakerForm, MakerRecovery, MakerReview, VerifyMakerBackup, type BackupPrompt, type CheckedReturn, type ReturnDisclosure } from './SwapMaker';
import { makeBackup, readBackup, sameBytes } from './swapBackup';

// The display codec uses Miden words. Load it after the user opens a Miden session.
const NonFungibleInventory = lazy(() => import('./NonFungibleInventory'));

type PrivateSendReview = PrivateFungibleSendReview | PrivateNonFungibleSendReview;
type PanelReview = Review | PrivateFungibleClaimReview | PrivateNonFungibleClaimReview | PrivateSendReview | SwapFillReview | SwapOfferReview;
type SwapKind = SwapFillReview['kind'] | SwapOfferReview['kind'];
const isSwap = (review: PanelReview): review is SwapFillReview | SwapOfferReview => review.kind === 'swap-fill' || review.kind === 'swap-offer';
type Disclosure = PrivateNoteDisclosure<ProvingMode> | PrivateFungibleClaimDisclosure<ProvingMode>
  | PrivateNonFungibleClaimDisclosure<ProvingMode> | PrivateFungibleSendDisclosure<ProvingMode>
  | PrivateNonFungibleSendDisclosure<ProvingMode> | SwapFillDisclosure<ProvingMode> | SwapOfferDisclosure<ProvingMode> | ReturnDisclosure;
type ConfirmDisclosure = (disclosure: Disclosure, signal: AbortSignal) => Promise<boolean>;
type TrackedOperation = { handle: OperationHandle; receipt?: Receipt };

type Binding = {
  lifetime: AbortController;
  recallJournal?: RecallJournal;
  session?: MidenSession<ProvingMode>;
  busy: boolean;
  recoveryFile?: File;
  payment?: TrackedOperation;
  privateClaim?: OperationHandle;
  privateSend?: PrivateSendReview;
  claimHandles?: OperationHandle[];
  originalOperations?: OperationHandle[];
  checkoutProposals?: Map<string, number>;
  swapProposalId?: string;
  swapKind?: SwapKind;
  savedMaker?: SwapOfferFiles;
  previousSwapId?: string;
};
type View = {
  latestSend?: SendBackup;
  claimHandles?: OperationHandle[];
  originalOperations?: OperationHandle[];
  makerOperation?: OperationHandle;
  makerError?: string;
  checkoutOpen?: boolean;
  checkoutJournal?: ReturnType<typeof createPaymentJournal>;
  session?: MidenSession<ProvingMode>;
  snapshot?: AccountSnapshot;
  review?: PanelReview;
  signedReviewId?: string;
  restoredApprovalId?: string;
  consent?: { disclosure: Disclosure; restoring?: boolean; decide(accept: boolean): void };
  picker?: { ids: readonly string[]; choose(id: string): void };
  stage?: string;
  error?: string;
  checkStatus?: boolean;
  leaving?: boolean;
  restoredSwap?: 'saved' | OperationStatus['status'];
  swapReceipt?: Receipt;
  swapRejected?: boolean;
  replacement?: StoredSwap;
  swapKind?: SwapKind;
  backupPrompt?: BackupPrompt;
  savedMaker?: SwapOfferFiles;
  checkedReturn?: CheckedReturn;
  restoredCreation?: { id: string; status: OperationStatus['status'] };
  returnClaim?: { noteId: string; proposalId: string };
};
type Props = {
  address: string;
  source: object | string;
  getWallet(lifetime: AbortController): Promise<EvmWallet>;
  disconnect(): Promise<void>;
  disconnectLabel: string;
};

const swapCheckpointKey = (wallet: string, accountId: string) => `gotty.example.swap-fill.v1.${wallet.toLowerCase()}.${accountId}`;

type StoredSwap = OperationHandle & { locallyRejected?: true; swapKind?: 'swap-offer' };

function operationHandle({ locallyRejected: _, swapKind: _kind, ...handle }: StoredSwap): OperationHandle { return handle; }

function readSwap(wallet: string, accountId: string): StoredSwap | undefined {
  const raw = sessionStorage.getItem(swapCheckpointKey(wallet, accountId));
  if (!raw) return;
  let saved: StoredSwap | null;
  try { saved = JSON.parse(raw); } catch { return; }
  // getOperationStatus validates the full handle against the connected account and Guardian.
  if (saved?.version === 1 && saved.network === 'testnet' && saved.accountId === accountId && typeof saved.proposalId === 'string') return saved;
}

class SwapSaveError extends Error {
  constructor(readonly beforeApproval: boolean) {
    super(beforeApproval
      ? 'Could not save this swap. The wallet stopped before requesting approval.'
      : 'Approval was recorded. The wallet stopped before broadcasting because the transaction ID could not be saved. Keep this tab open to check status.');
  }
}

const restoredSwapText = {
  saved: 'Check status to find your last swap fill from this tab.',
  pending: 'Your last swap fill is pending.',
  unknown: 'The result of your last swap fill is still unknown.',
  replaced: 'Your last swap fill was replaced.',
  expired: 'Your last swap fill expired.',
};

const restoredOfferText = {
  saved: 'Check status for the creation of your last swap offer.',
  pending: 'Creation of your last swap offer is pending.',
  unknown: 'The result of your last offer creation is still unknown.',
  replaced: 'Another proposal replaced this creation attempt.',
  expired: 'The transaction to create this offer expired before inclusion.',
};

const units = (amount: bigint) => `${formatAmount(amount)} USDCx`;
const message = (error: unknown) => error instanceof Error ? error.message : 'The wallet request failed.';

function checkSendFile(review: PrivateSendReview | undefined, file: SendFile): asserts review is PrivateSendReview {
  if (!review || review.senderId !== file.senderId || review.recipientId !== file.recipientId ||
      review.id !== file.proposalId || review.noteId !== file.noteId || !sameSendAssets(review, file)) {
    throw new Error('The sender backup does not match the reviewed private transfer.');
  }
}

function Confirmation({ receipt, label = 'Confirmed' }: { receipt: Receipt; label?: string }) {
  return <p role="status">{label}{receipt.block === undefined ? ' by Guardian' : ` in block ${receipt.block}`}.
    {receipt.txId && <> <a href={`https://testnet.midenscan.com/tx/${receipt.txId}`} target="_blank" rel="noreferrer">View transaction</a></>}</p>;
}

function RecentActivity({ snapshot, tokenId }: { snapshot: Snapshot; tokenId: string }) {
  const rows = snapshot.history.flatMap(({ inputNotes, outputNotes, timestamp, decodeWarnings }) => [
    ...inputNotes.map(note => ({ note, action: 'Claimed' })),
    // A swap fill also emits a P2ID. An ordinary outgoing payment has no input note.
    ...(inputNotes.length === 0 && !decodeWarnings?.some(w => w.section === 'input_notes' || w.section === 'tx_summary')
      ? outputNotes.map(note => ({ note, action: 'Sent' })) : []),
  ].flatMap(({ note, action }) => {
    if (note.tag !== 'p2id' && note.tag !== 'p2ide') return [];
    const asset = note.assets.find(item => item.assetId === tokenId);
    return asset?.amount ? [{ noteId: note.noteId, action, amount: BigInt(asset.amount), timestamp }] : [];
  }));
  return <details><summary>Recent confirmed USDCx payments</summary>
    {rows.length ? <ul>{rows.map(row => <li key={`${row.action}:${row.noteId}`}>
      {row.action} {units(row.amount)} · <time dateTime={row.timestamp}>{new Date(row.timestamp).toLocaleString()}</time><br />
      <code>{row.noteId}</code>
    </li>)}</ul> : <p>No recent payments.</p>}
  </details>;
}

export function WalletPanel({ address, source, getWallet, disconnect, disconnectLabel }: Props) {
  const binding = useRef<Binding | null>(null);
  const retainedHost = useRef<AbortController>(undefined);
  const chosenId = useRef<string>(undefined);
  const [view, setView] = useState<View>({});
  const [proving, setProving] = useState<ProvingMode>('remote');
  const [recallActive, setRecallActive] = useState(false);

  function releaseRetainedHost() {
    const host = retainedHost.current;
    retainedHost.current = undefined;
    host?.abort();
  }
  function release(keepRetainedHost = false) {
    const previous = binding.current;
    binding.current = null;
    if (!keepRetainedHost) releaseRetainedHost();
    previous?.lifetime.abort();
    void previous?.session?.close().catch(console.error);
  }
  useLayoutEffect(() => {
    chosenId.current = undefined;
    setView({});
    return release;
  }, [address, source]);

  function update(current: Binding, change: Partial<View>) {
    if (binding.current === current) setView(previous => binding.current === current ? { ...previous, ...change } : previous);
  }

  function rememberOperation(current: Binding, handle: OperationHandle) {
    let original: OperationHandle;
    try { original = parseOperationHandle(handle, current.session?.id ?? handle.accountId); }
    catch { return; }
    const previous = current.originalOperations ?? [];
    if (!original.txId && previous.some(item => item.proposalId === original.proposalId && item.txId)) return;
    current.originalOperations = [original, ...previous.filter(item => item.proposalId !== original.proposalId ||
      (item.txId && item.txId !== original.txId))];
    update(current, { originalOperations: current.originalOperations });
  }

  async function connect() {
    if (binding.current) return;
    const recallJournal = createRecallJournal(address);
    const current: Binding = { lifetime: new AbortController(), busy: true, recallJournal };
    const checkoutJournal = createPaymentJournal();
    const { signal } = current.lifetime;
    binding.current = current;
    function hostLost() {
      if (binding.current !== current && retainedHost.current !== current.lifetime) return;
      chosenId.current = undefined;
      release();
      setView({ error: 'The connected wallet changed or disconnected.' });
    }
    signal.addEventListener('abort', hostLost, { once: true });
    setView(previous => ({ ...previous, error: undefined, stage: 'Connecting to Miden…' }));
    try {
      const wallet = await getWallet(current.lifetime);
      signal.throwIfAborted();
      const session = await connectMiden({
        wallet, signal, proving, accountId: chosenId.current,
        async onOperationUpdate(handle, operationSignal) {
          operationSignal.throwIfAborted();
          await recallJournal.update(handle, operationSignal);
          operationSignal.throwIfAborted();
          if (current.checkoutProposals?.get(handle.proposalId) === handle.nonce) {
            rememberOperation(current, handle);
            await checkoutJournal.onOperationUpdate(handle, operationSignal);
            return;
          }
          if (current.privateSend?.id === handle.proposalId) {
            const saved = await saveSendBackup(address, handle, operationSignal, current.privateSend);
            current.payment = { handle: saved.operation };
            update(current, { latestSend: saved });
            return;
          }
          if (current.privateClaim?.proposalId === handle.proposalId && current.privateClaim.nonce === handle.nonce) {
            const handles = mergeClaimHandle(current.claimHandles ?? [], handle);
            current.claimHandles = handles;
            current.payment = { handle: handles[0] };
            update(current, { claimHandles: handles });
            try { saveClaimHandles(address, handle.accountId, handles); }
            catch { throw new Error(handle.txId
              ? 'The signed claim stopped before broadcast because the transaction ID could not be saved. Download the operation handle to check its status.'
              : 'The claim stopped before requesting a new approval because its operation handle could not be saved.'); }
            return;
          }
          rememberOperation(current, handle);
          if (handle.proposalId !== current.swapProposalId) {
            current.payment = { handle };
            return;
          }
          try {
            const saved = readSwap(address, handle.accountId);
            if (saved && saved.proposalId !== handle.proposalId && saved.proposalId !== current.previousSwapId) {
              throw new Error('Another swap is being tracked in this tab.');
            }
            // Reopening the same proposal must retain an already saved transaction ID.
            const checkpoint = saved?.proposalId === handle.proposalId && saved.txId && !handle.txId ? operationHandle(saved) : handle;
            sessionStorage.setItem(swapCheckpointKey(address, handle.accountId), JSON.stringify(
              current.swapKind === 'swap-offer' ? { ...checkpoint, swapKind: 'swap-offer' } : checkpoint));
            const tracked = current.payment;
            const sameTransaction = tracked?.handle.proposalId === checkpoint.proposalId && tracked.handle.txId === checkpoint.txId;
            current.payment = { handle: checkpoint, receipt: sameTransaction ? tracked.receipt : undefined };
          } catch { throw new SwapSaveError(!handle.txId); }
        },
        selectAccount: (ids, selectionSignal) => new Promise<string>((resolve, reject) => {
          selectionSignal.throwIfAborted();
          const cancel = () => reject(selectionSignal.reason);
          selectionSignal.addEventListener('abort', cancel, { once: true });
          update(current, { picker: { ids, choose(id) {
            selectionSignal.removeEventListener('abort', cancel);
            update(current, { picker: undefined });
            resolve(id);
          } } });
        }),
      });
      if (binding.current !== current) { await session.close(); return; }
      releaseRetainedHost();
      current.session = session;
      chosenId.current = session.id;
      function ended() {
        if (binding.current !== current) return;
        const reason: unknown = session.signal.reason;
        if (!(reason instanceof GuardianSessionEndedError)) { hostLost(); return; }
        binding.current = null;
        current.session = undefined;
        // Keep listening to the host while its last successful balance is on screen.
        // The Miden session and its signing authority end immediately.
        retainedHost.current = current.lifetime;
        void session.close().catch(console.error);
        setView(previous => ({ snapshot: previous.snapshot, error: reason.message }));
      }
      if (session.signal.aborted) { ended(); return; }
      session.signal.addEventListener('abort', ended, { once: true });
      let saved: StoredSwap | undefined;
      try { saved = readSwap(address, session.id); } catch { /* The account can open with an unavailable tab store. */ }
      try { current.claimHandles = readClaimHandles(address, session.id); } catch { /* Portable handles still work without tab storage. */ }
      if (saved) {
        current.payment = { handle: operationHandle(saved) };
        rememberOperation(current, current.payment.handle);
        current.swapProposalId = saved.proposalId;
        current.swapKind = saved.swapKind ?? 'swap-fill';
      }
      update(current, { session, checkoutJournal, claimHandles: current.claimHandles, snapshot: undefined, swapReceipt: undefined, swapRejected: saved?.locallyRejected,
        restoredSwap: saved ? 'saved' : undefined, swapKind: current.swapKind, stage: 'Reading your account…' });
      const snapshot = await session.refresh();
      update(current, { snapshot: saved ? { ...snapshot, receipt: undefined } : snapshot });
    } catch (error) {
      if (binding.current !== current) return;
      if (!current.session) {
        if (error instanceof DOMException && error.name === 'AbortError') { hostLost(); return; }
        release(true);
        setView(previous => ({ snapshot: previous.snapshot, error: message(error) }));
      } else {
        update(current, { error: message(error) });
      }
    } finally {
      current.busy = false;
      update(current, { stage: undefined });
    }
  }

  async function run(stage: string, action: (session: MidenSession<ProvingMode>, current: Binding) => Promise<void>) {
    const current = binding.current;
    if (!current?.session || current.busy) return;
    current.busy = true;
    update(current, { stage, error: undefined });
    try { await action(current.session, current); }
    catch (error) { update(current, { error: message(error) }); }
    finally { current.busy = false; update(current, { stage: undefined }); }
  }
  async function checkSwap(session: MidenSession<ProvingMode>, current: Binding, payment: TrackedOperation) {
    const { handle } = payment;
    const [account, lookup] = await Promise.allSettled([
      session.refresh(),
      payment.receipt?.block !== undefined ? undefined : session.getOperationStatus(handle),
    ]);
    const result = lookup.status === 'fulfilled' ? lookup.value : undefined;
    const wrongProposal = result?.status === 'confirmed' && result.receipt.proposalId !== handle.proposalId;
    const sources = [account.status === 'fulfilled' ? account.value.receipt : undefined,
      result?.status === 'confirmed' ? result.receipt : undefined];
    for (const receipt of sources) {
      if (receipt?.proposalId !== handle.proposalId) continue;
      if (handle.txId && receipt.txId === handle.txId && receipt.block !== undefined) payment.receipt = receipt;
      else payment.receipt ??= { proposalId: handle.proposalId };
    }
    // Rechecking a swap during a review must not erase an unrelated transfer.
    const previous = view.review ? view.snapshot?.receipt : undefined;
    const transferReceipt = previous?.proposalId === handle.proposalId ? undefined : previous;
    const checked = account.status === 'fulfilled' && lookup.status === 'fulfilled' && !wrongProposal;
    update(current, {
      ...(account.status === 'fulfilled' && { snapshot: { ...account.value, receipt: transferReceipt } }),
      swapReceipt: payment.receipt, checkStatus: view.checkStatus && !checked,
      ...(payment.receipt ? { restoredSwap: 'confirmed' } : result && !wrongProposal && { restoredSwap: result.status }),
    });
    if (wrongProposal) throw new Error('The saved swap receipt has a different proposal ID.');
    if (lookup.status === 'rejected') throw lookup.reason;
    if (account.status === 'rejected') throw account.reason;
  }

  function refresh() {
    void run('Checking Miden…', async (session, current) => {
      const payment = current.payment;
      // A previous swap can settle while another unsigned review is open.
      // Leave a signed approval or an explicit replacement decision untouched.
      if (payment && current.swapProposalId === payment.handle.proposalId &&
          !resumeApproval && !replacement && payment.handle.proposalId !== review?.id) {
        await checkSwap(session, current, payment);
        return;
      }
      if (review) {
        const account = await session.refresh();
        update(current, { snapshot: { ...account, receipt: view.snapshot?.receipt } });
        return;
      }
      const snapshot = await session.refresh();
      // Refresh already reconciles an in-flight submission. Only a matching Guardian
      // receipt can be enriched with a block and transaction link below.
      if (payment && snapshot.receipt?.proposalId !== payment.handle.proposalId) {
        update(current, { snapshot: { ...snapshot, receipt: payment.receipt }, checkStatus: false });
        return;
      }
      const showSnapshot = (receipt = snapshot.receipt) => update(current, {
        snapshot: { ...snapshot, receipt }, checkStatus: false,
      });
      if (!payment?.handle.txId || snapshot.receipt?.block !== undefined) {
        showSnapshot();
        return;
      }
      if (!payment.receipt) {
        // Show the latest balance and height even if the separate receipt lookup fails.
        update(current, { snapshot: { ...snapshot, receipt: undefined }, checkStatus: true });
        const status = await session.getOperationStatus(payment.handle);
        if (current.payment !== payment) return;
        if (status.status === 'confirmed' && status.receipt.block !== undefined &&
            status.receipt.proposalId === payment.handle.proposalId && status.receipt.txId === payment.handle.txId) {
          payment.receipt = status.receipt;
        }
      }
      showSnapshot(payment.receipt);
    });
  }
  function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    void run('Preparing transfer…', async (session, current) => {
      const review = await session.prepareSend({ to: String(data.get('recipient')), amount: parseAmount(String(data.get('amount'))) });
      update(current, { review });
    });
  }
  function ask(current: Binding, signal: AbortSignal, show: (decide: (accept: boolean) => void) => Partial<View>, clear: Partial<View>) {
    signal.throwIfAborted();
    return new Promise<boolean>((resolve, reject) => {
      let settled = false;
      const aborted = () => { update(current, clear); reject(signal.reason); };
      signal.addEventListener('abort', aborted, { once: true });
      update(current, show(accept => {
        if (settled || signal.aborted || binding.current !== current) return;
        settled = true;
        signal.removeEventListener('abort', aborted);
        update(current, clear);
        resolve(accept);
      }));
    });
  }
  async function withDisclosure<T>(current: Binding, action: (confirm: ConfirmDisclosure) => Promise<T>, restoring = false): Promise<T | undefined> {
    let declined = false;
    try {
      return await action(async (disclosure, signal) => {
        const accepted = await ask(current, signal, decide => ({ consent: { disclosure, restoring, decide } }), { consent: undefined });
        declined = !accepted;
        return accepted;
      });
    } catch (error) {
      if (!declined) throw error;
    }
  }
  async function preparePrivateReview(current: Binding, prepare: (confirm: ConfirmDisclosure) => Promise<PanelReview>) {
    const review = await withDisclosure(current, prepare);
    if (review) update(current, { review });
  }
  function claim(noteId: string, expected?: SwapAsset) {
    void run('Preparing claim…', (session, current) => preparePrivateReview(current, async confirmDisclosure => {
      const review = await session.prepareClaim(noteId, { faucetId: expected?.faucetId, confirmDisclosure });
      if (expected && (review.kind !== 'claim' || review.noteId !== noteId || review.amount !== expected.amount || review.faucetId !== expected.faucetId)) {
        session.cancelReview(review.id);
        throw new Error('The claim differs from the verified swap return.');
      }
      return review;
    }));
  }
  function preparePrivateSend(to: string, selection: SendAssets) {
    void run('Preparing private asset send…', (session, current) => preparePrivateReview(current, async confirmDisclosure => {
      let review: PrivateSendReview | undefined;
      const options = {
        to, confirmDisclosure, signal: current.lifetime.signal,
        async saveNoteFile(file: SendFile, signal: AbortSignal) {
          checkSendFile(review, file);
          const saved = await saveSendBackup(address, review.operation, signal, file);
          update(current, { latestSend: saved });
        },
      };
      review = 'asset' in selection
        ? await session.preparePrivateNonFungibleSend({ ...options, asset: selection.asset })
        : await session.preparePrivateFungibleSend({ ...options, assets: selection.assets });
      if ('asset' in selection && (review.senderId !== session.id || review.recipientId !== to || !sameSendAssets(selection, review))) {
        session.cancelReview(review.id);
        throw new Error('The transfer differs from the selected vault asset or recipient.');
      }
      return review;
    }));
  }
  function restorePrivateSend({ operation, file }: SendBackup) {
    void run('Checking the published private transfer…', async (session, current) => {
      const review = await withDisclosure<PrivateSendReview>(current, confirmDisclosure => {
        const options = { operation, confirmDisclosure, signal: current.lifetime.signal };
        return 'asset' in file
          ? session.restoreSignedPrivateNonFungibleSend({ ...options, file })
          : session.restoreSignedPrivateFungibleSend({ ...options, file });
      }, true);
      if (!review) return;
      try {
        checkSendFile(review, file);
        const handle = mergeOperationHandle(operation, review.operation);
        const saved = await saveSendBackup(address, handle, current.lifetime.signal, file);
        if (saved.operation.txId) {
          update(current, { latestSend: saved });
          throw new Error('This approval already has a saved transaction. Check its funding receipt.');
        }
        update(current, { review, latestSend: saved, signedReviewId: review.id, restoredApprovalId: review.id });
      } catch (failure) { session.cancelReview(review.id); throw failure; }
    });
  }
  function prepareNonFungibleClaim(input: PieceClaimInput) {
    void run('Preparing private non-fungible claim…', (session, current) => preparePrivateReview(current, confirmDisclosure =>
      session.preparePrivateNonFungibleClaim({ ...input, confirmDisclosure, signal: current.lifetime.signal })));
  }
  function prepareFungibleClaim({ noteId, file, expectedAssets }: { noteId: string; file: File; expectedAssets: FungibleAmount[] }) {
    void run('Preparing private asset claim…', async (session, current) => {
      const noteBytes = new Uint8Array(await file.arrayBuffer());
      session.signal.throwIfAborted();
      await preparePrivateReview(current, confirmDisclosure => session.preparePrivateFungibleClaim({
        noteId, noteBytes, expectedAssets, confirmDisclosure, signal: current.lifetime.signal,
      }));
    });
  }
  function prepareSwap(noteId: string, file: File) {
    void run('Reading private swap offer…', async (session, current) => {
      const noteBytes = new Uint8Array(await file.arrayBuffer());
      current.lifetime.signal.throwIfAborted();
      session.signal.throwIfAborted();
      await preparePrivateReview(current, confirmDisclosure => session.prepareSwapFill({ noteId, noteBytes, confirmDisclosure }));
    });
  }
  async function saveMakerFiles(current: Binding, operation: OperationHandle | undefined, files: SwapOfferFiles, signal: AbortSignal) {
    signal.throwIfAborted();
    if (binding.current !== current || !operation || operation.proposalId !== files.proposalId || operation.accountId !== files.makerId) {
      throw new Error('The maker backup does not match the reviewed proposal.');
    }
    const previous = current.savedMaker;
    if (previous?.proposalId === files.proposalId) {
      if (previous.noteId !== files.noteId || previous.offer.faucetId !== files.offer.faucetId || previous.offer.amount !== files.offer.amount ||
          previous.request.faucetId !== files.request.faucetId || previous.request.amount !== files.request.amount ||
          !sameBytes(previous.offerFile, files.offerFile) || !sameBytes(previous.returnFile, files.returnFile)) {
        throw new Error('The files for this signed offer have changed.');
      }
      return;
    }
    const copy = { ...files, offer: { ...files.offer }, request: { ...files.request },
      offerFile: Uint8Array.from(files.offerFile), returnFile: Uint8Array.from(files.returnFile) };
    const blob = makeBackup({ files: copy, operation });
    const verified = await ask(current, signal, decide => ({ backupPrompt: { blob, noteId: copy.noteId, decide } }), { backupPrompt: undefined });
    signal.throwIfAborted();
    if (!verified) throw new Error('Backup cancelled before wallet approval.');
    current.savedMaker = copy;
    update(current, { savedMaker: copy, checkedReturn: undefined, restoredCreation: undefined });
  }
  function createOffer(offer: SwapAsset, request: SwapAsset) {
    void run('Preparing private offer…', (session, current) => preparePrivateReview(current, async confirmDisclosure => {
      let operation: OperationHandle | undefined;
      const review = await session.prepareSwapOffer({ offer, request, confirmDisclosure,
        saveOfferFiles: (files, signal) => saveMakerFiles(current, operation, files, signal) });
      operation = review.operation;
      return review;
    }));
  }
  function lookupReturn(file: File) {
    void run('Checking the private offer and return…', async (session, current) => {
      const previous = view.checkedReturn?.source === file ? view.checkedReturn : undefined;
      const { files, operation } = previous ?? await readBackup(file, session.id);
      if (current.recoveryFile !== file) return;
      session.signal.throwIfAborted();
      let terms: ReturnDisclosure | undefined;
      const result = await withDisclosure(current, confirm => session.importSwapReturn({
        noteId: files.noteId, offerFile: files.offerFile, returnFile: files.returnFile,
        confirmDisclosure(details, signal) { terms = details; return confirm(details, signal); },
      }));
      if (result && terms && current.recoveryFile === file) {
        update(current, { checkedReturn: { source: file, operation, files, terms, result, verifiedCreation: previous?.verifiedCreation } });
      }
    });
  }
  function verifyCreation(checked: CheckedReturn) {
    void run('Checking the creation with Guardian…', async (session, current) => {
      if (current.recoveryFile !== checked.source || checked.result.status !== 'awaiting-fill' || checked.verifiedCreation) return;
      const verified = await session.verifySwapOfferCreation(checked.operation, checked.terms.noteId);
      if (current.recoveryFile !== checked.source) return;
      if (!verified) throw new Error('Guardian could not confirm that the saved creation issued this offer. The file is unavailable to share.');
      update(current, { checkedReturn: { ...checked, verifiedCreation: true } });
    });
  }
  function selectRecovery(file?: File) {
    const current = binding.current;
    if (!current) return;
    current.recoveryFile = file;
    update(current, { checkedReturn: undefined, restoredCreation: undefined, savedMaker: undefined,
      makerOperation: undefined, makerError: undefined });
    const session = current.session;
    if (!file || !session) return;
    const selected = () => current.recoveryFile === file && !session.signal.aborted;
    void readBackup(file, session.id).then(({ operation }) => {
      if (!selected()) return;
      let makerOperation: OperationHandle;
      try { makerOperation = parseOperationHandle(operation, session.id); }
      catch {
        update(current, { makerError: 'The creation record is invalid. Choose the original maker recovery file for this account.' });
        return;
      }
      update(current, { makerOperation });
    }).catch(error => {
      if (selected()) update(current, { makerError: message(error) });
    });
  }
  // Keep downloads tied to the selected file, even when this tab knows a later transaction.
  const submittedCreation = view.originalOperations?.find(item =>
    item.txId && item.proposalId === view.makerOperation?.proposalId);

  function restoreCreation(file: File) {
    void run('Looking for the signed offer creation…', async (session, current) => {
      const { operation, files } = await readBackup(file, session.id);
      if (current.recoveryFile !== file) return;
      session.signal.throwIfAborted();
      const saved = readSwap(address, session.id);
      // A proposal-only tab record must not upgrade an incomplete file or hide a submitted transaction.
      const submitted = saved?.proposalId === operation.proposalId && saved.txId ? operationHandle(saved) : submittedCreation;
      const handle = submitted && operation.txId ? mergeOperationHandle(submitted, operation) : submitted ?? operation;
      const showStatus = async () => {
        const status = await session.getOperationStatus(handle);
        if (current.recoveryFile !== file) return;
        if (status.status === 'confirmed' && status.receipt.proposalId !== handle.proposalId) throw new Error('The saved creation has a different receipt.');
        update(current, { restoredCreation: { id: handle.proposalId, status: status.status } });
      };
      const terminal = current.swapProposalId === handle.proposalId && (view.restoredSwap === 'expired' || view.restoredSwap === 'replaced');
      if (handle.txId || handle.approvalExpiresAt === undefined || terminal || view.swapReceipt?.proposalId === handle.proposalId) {
        await showStatus();
        return;
      }
      let consented = false;
      try {
        const review = await withDisclosure(current, confirm => session.restoreSwapOffer({ operation: handle, files,
          confirmDisclosure: async (details, signal) => { consented = await confirm(details, signal); return consented; } }), true);
        if (review && current.recoveryFile !== file) { session.cancelReview(review.id); return; }
        if (review) {
          current.savedMaker = files;
          update(current, { review, signedReviewId: review.id, restoredApprovalId: review.id, savedMaker: files, checkedReturn: undefined, restoredCreation: undefined });
        }
      } catch (error) {
        if (consented && !session.signal.aborted) {
          try { await showStatus(); }
          catch (lookupError) { throw new Error(`${message(error)} Status lookup also failed. ${message(lookupError)}`, { cause: lookupError }); }
        }
        throw error;
      }
    });
  }
  function keepPreviousSwap(review: PanelReview, saved: StoredSwap) {
    const current = binding.current;
    if (!current?.session || current.busy) return;
    current.session.cancelReview(review.id);
    const handle = operationHandle(saved);
    if (current.payment?.handle.proposalId !== handle.proposalId) current.payment = { handle };
    current.swapProposalId = handle.proposalId;
    current.swapKind = saved.swapKind ?? 'swap-fill';
    update(current, { swapKind: current.swapKind, review: undefined, signedReviewId: undefined, restoredApprovalId: undefined, replacement: undefined, checkStatus: false, swapRejected: saved.locallyRejected,
      swapReceipt: current.payment.receipt, restoredSwap: current.payment.receipt ? 'confirmed' : 'saved' });
  }

  function authorize(review: PanelReview, replaceId?: string) {
    const resuming = view.signedReviewId === review.id;
    void run(resuming ? 'Checking the signed approval with Guardian…' : 'Authorizing and submitting…', async (session, current) => {
      if (isSwap(review)) {
        let saved: StoredSwap | undefined;
        try { saved = readSwap(address, session.id); } catch {
          if (resuming) throw new Error('The saved swap checkpoint is unavailable. Try again when this tab can read its storage.');
          throw new SwapSaveError(true);
        }
        const terminal = saved && current.payment?.handle.proposalId === saved.proposalId && current.swapProposalId === saved.proposalId &&
          (current.payment.receipt || view.restoredSwap === 'expired' || view.restoredSwap === 'replaced');
        if (saved && saved.proposalId !== review.id && saved.proposalId !== replaceId && !terminal) {
          update(current, { replacement: saved });
          return;
        }
        current.previousSwapId = saved?.proposalId;
      }
      current.privateClaim = review.kind === 'claim' && ('assets' in review || 'asset' in review) ? review.operation : undefined;
      current.privateSend = review.kind === 'send' && ('assets' in review || 'asset' in review) ? review : undefined;
      const previousSwap = current.swapProposalId;
      const previousKind = current.swapKind;
      current.swapProposalId = isSwap(review) ? review.id : undefined;
      current.swapKind = isSwap(review) ? review.kind : undefined;
      const returnResult = view.checkedReturn?.result;
      const returnClaim = review.kind === 'claim' && 'faucetId' in review && returnResult?.status === 'imported' && returnResult.noteId === review.noteId
        ? { proposalId: review.id, noteId: review.noteId } : undefined;
      update(current, { checkStatus: true, swapKind: current.swapKind, returnClaim, restoredSwap: undefined, swapReceipt: undefined, swapRejected: false, replacement: undefined,
        snapshot: view.snapshot && { ...view.snapshot, receipt: undefined } });
      let keepSignedReview = false;
      try {
        if (resuming && view.restoredApprovalId !== review.id) await session.resumeSignedApproval(review.id, current.lifetime.signal);
        else await session.authorize(review.id, current.lifetime.signal);
      }
      catch (error) {
        if (error instanceof ApprovalPublicationError && error.proposalId === review.id &&
            !session.signal.aborted && !current.lifetime.signal.aborted) {
          keepSignedReview = true;
          update(current, { signedReviewId: review.id });
          return;
        }
        if (resuming && error instanceof SwapSaveError && error.beforeApproval) {
          throw new Error('The tab could not save the checkpoint for this signed approval. Check its status.', { cause: error });
        }
        if (isSwap(review) && (current.payment?.handle.proposalId !== review.id || (error instanceof SwapSaveError && error.beforeApproval))) {
          current.swapProposalId = previousSwap;
          current.swapKind = previousKind;
          update(current, { swapKind: previousKind, checkStatus: false, restoredSwap: view.restoredSwap, swapReceipt: view.swapReceipt, swapRejected: view.swapRejected });
        } else if (!resuming && !(error instanceof Error)) {
          // A saved proposal can outlive the prompt. Only a typed rejection establishes a refusal.
          throw new Error('We couldn’t confirm the result. The wallet request may have been declined or interrupted.', { cause: error });
        }
        if (!isSwap(review) || !(error instanceof WalletRequestError) || error.code !== 'wallet_request_rejected') throw error;
        update(current, { checkStatus: false, swapRejected: true });
        const handle = current.payment?.handle;
        if (handle?.proposalId === review.id) {
          try {
            const saved = readSwap(address, handle.accountId);
            if (saved?.proposalId !== review.id) throw new Error('The saved swap changed.', { cause: error });
            sessionStorage.setItem(swapCheckpointKey(address, handle.accountId), JSON.stringify({ ...saved, locallyRejected: true }));
          }
          catch (failure) { throw new Error('This wallet declined approval. The tab could not save that decision.', { cause: failure }); }
        }
      } finally {
        if (!keepSignedReview) {
          session.cancelReview(review.id);
          update(current, { review: undefined, signedReviewId: undefined, restoredApprovalId: undefined });
        }
      }
    });
  }

  async function leaveHost() {
    release();
    chosenId.current = undefined;
    const current: Binding = { lifetime: new AbortController(), busy: true };
    binding.current = current;
    setView({ leaving: true, stage: 'Disconnecting wallet…' });
    let error: string | undefined;
    try { await disconnect(); }
    catch (failure) { error = message(failure); }
    if (binding.current === current) { release(); setView({ error }); }
  }

  const { session, snapshot, review, stage, consent, replacement } = view;
  const resumeApproval = Boolean(review && review.id === view.signedReviewId);
  const resubmission = snapshot?.retrySubmission;
  const share = view.checkedReturn
    ? view.checkedReturn.result.status === 'awaiting-fill' && view.checkedReturn.verifiedCreation
      ? { noteId: view.checkedReturn.terms.noteId, offerFile: view.checkedReturn.files.offerFile } : undefined
    : view.savedMaker && view.swapReceipt?.proposalId === view.savedMaker.proposalId && view.swapReceipt.block !== undefined ? view.savedMaker : undefined;
  const busy = Boolean(stage) || recallActive;
  const stale = signingClosed(review?.expiresAt, snapshot?.syncHeight);
  const approvalDisabled = busy || stale || (!resumeApproval && snapshot?.pending);
  const paymentBlocked = busy || Boolean(review || view.checkStatus);
  const canPrepare = Boolean(session && snapshot && !snapshot.pending && !paymentBlocked);
  return <>
    <section>
      <h2>Connected Ethereum wallet</h2>
      <p><code>{address}</code></p>
      {!session && !view.leaving && <ProvingChoice mode={proving} remoteUrl={midenTestnet.proverUrl} disabled={busy} onChange={setProving} />}
      <div className="actions">
        {!session && !busy && <button onClick={() => void connect()}>{chosenId.current ? 'Reconnect to Miden' : 'Connect to Miden'}</button>}
        {!session && busy && !view.leaving && <button className="secondary" onClick={() => {
          chosenId.current = undefined;
          release();
          setView({});
        }}>Cancel connection</button>}
        <button className="secondary" disabled={view.leaving} onClick={() => void leaveHost()}>{disconnectLabel}</button>
      </div>
    </section>
    {stage && <p role="status">{stage}</p>}
    {view.error && <p role="alert">{view.error}</p>}
    {consent && session && (consent.disclosure.action === 'swap-fill'
      ? <SwapConsent disclosure={consent.disclosure} tokenId={session.tokenId} decide={consent.decide} />
      : consent.disclosure.action === 'swap-offer' || consent.disclosure.action === 'swap-return'
      ? <MakerConsent restoring={consent.restoring} disclosure={consent.disclosure} tokenId={session.tokenId} decide={consent.decide} />
      : ('assets' in consent.disclosure || 'asset' in consent.disclosure) && consent.disclosure.action === 'send'
      ? <PrivateSendConsent disclosure={consent.disclosure} tokenId={session.tokenId} restoring={consent.restoring} decide={consent.decide} />
      : 'assets' in consent.disclosure || 'asset' in consent.disclosure ? <PrivateAssetClaimConsent disclosure={consent.disclosure} tokenId={session.tokenId} decide={consent.decide} />
      : <section aria-labelledby="private-claim-title">
      <h2 id="private-claim-title">Prepare a private claim</h2>
      <p>Claim {consent.disclosure.faucetId === session.tokenId ? units(consent.disclosure.amount) : `${consent.disclosure.amount} base units`} from note <code>{consent.disclosure.noteId}</code>.</p>
      <dl>
        <dt>Asset issuer</dt><dd><code>{consent.disclosure.faucetId}</code></dd>
        <dt>Guardian</dt><dd><code>{consent.disclosure.guardian.url}</code> receives {consent.disclosure.guardian.receives === 'full-input-note' ? 'the full input note' : 'payment details and note salt'} when you approve a new proposal.</dd>
        <ProverDetails prover={consent.disclosure.prover} />
        <dt>Miden RPC</dt><dd><code>{consent.disclosure.rpc.url}</code> receives sync queries containing tracked account IDs, note tags and nullifier prefixes. It can look up {consent.disclosure.rpc.noteLookup === 'input-note-id-if-needed' ? 'the input note ID if needed' : 'the output note ID'} and receives the proven transaction on submission.</dd>
        <dt>Validators</dt><dd>The validator set can decrypt the transaction inputs submitted through Miden RPC.</dd>
      </dl>
      <div className="actions"><button className="secondary" onClick={() => consent.decide(false)}>Cancel claim</button>
        <button onClick={() => consent.decide(true)}>Continue to review</button></div>
    </section>)}
    {view.backupPrompt && <VerifyMakerBackup key={view.backupPrompt.noteId} prompt={view.backupPrompt} />}
    {view.picker && <section><h2>Choose a Miden account</h2>
      {view.picker.ids.map(id => <p key={id}><button className="secondary" onClick={() => view.picker?.choose(id)}><code>{id}</code></button></p>)}
    </section>}
    {!session && snapshot && <p>Your last known balance was {units(snapshot.balance)}. Reconnect to update it.</p>}
    {session && view.checkoutOpen && view.checkoutJournal && <PaymentCheckout session={session} ethereumAddress={address} journal={view.checkoutJournal}
      onApprove={operation => {
        const current = binding.current;
        if (current?.session === session) {
          (current.checkoutProposals ??= new Map()).set(operation.proposalId, operation.nonce);
          rememberOperation(current, operation);
        }
      }} onClose={() => setView(v => ({ ...v, checkoutOpen: false }))} />}
    {session && !view.checkoutOpen && <>
      <section>
        <h2>Your Miden account</h2>
        <p><code>{session.address}</code></p>
        <p>{snapshot ? units(snapshot.balance) : 'Balance unavailable'}</p>
        <div className="actions"><button className="secondary" disabled={busy} onClick={refresh}>Check status</button>
          <button className="secondary" disabled={paymentBlocked} onClick={() => setView(v => ({ ...v, checkoutOpen: true }))}>Open merchant checkout</button>
          <a href="https://faucet.testnet.miden.io" target="_blank" rel="noreferrer">Testnet faucet</a></div>
        {view.swapRejected && <p role="status">This wallet declined approval.{!view.swapReceipt && ' Another signer can complete a proposal that was already on Guardian. Check status for that result.'}</p>}
        {view.restoredSwap && view.restoredSwap !== 'confirmed' && <p role="status">{view.swapRejected && view.restoredSwap === 'unknown'
          ? 'The proposal’s status on Miden is still unknown.' : (view.swapKind === 'swap-offer' ? restoredOfferText : restoredSwapText)[view.restoredSwap]}</p>}
        {resumeApproval ? null : view.checkStatus ? <p role="status">{view.swapKind === 'swap-offer' ? 'Check the status of the offer creation.' : 'Check the transaction status before making another payment.'}</p>
          : view.swapReceipt ? <Confirmation receipt={view.swapReceipt} label={view.swapKind === 'swap-offer' ? 'Offer creation confirmed' : undefined} />
          : resubmission ? <div>
            <p>Delivery unconfirmed for <code>{resubmission.txId}</code>. This transaction expires at block {resubmission.txExpiresAt}.</p>
            <button disabled={busy || Boolean(review)} onClick={() => void run('Resending transaction…', async (s, current) => {
              update(current, { checkStatus: true, snapshot: snapshot && { ...snapshot, retrySubmission: undefined } });
              await s.retrySubmission(resubmission.txId, current.lifetime.signal);
            })}>Resend this transaction</button>
          </div>
          : snapshot?.retryProof ? <p>Proof pending. <button disabled={busy || Boolean(review)} onClick={() => void run('Retrying proof…', async (s, current) => {
            update(current, { checkStatus: true });
            await s.retryProof(current.lifetime.signal);
          })}>Retry proof</button></p>
          : snapshot?.pending ? <p role="status"><PendingUpdate snapshot={snapshot} operations={view.originalOperations} /></p>
          : snapshot?.expired ? <p role="status">Transaction expired.</p>
          : snapshot?.receipt && <Confirmation receipt={snapshot.receipt} label={view.returnClaim?.proposalId === snapshot.receipt.proposalId ? 'Return claim confirmed' : undefined} />}
        {snapshot?.recoveryIncomplete && <p>Note recovery is incomplete. Check status again.</p>}
        <Suspense fallback={null}><NonFungibleInventory key={session.id} accountId={session.id} snapshot={snapshot} disabled={!canPrepare}
          prepare={(to, asset) => preparePrivateSend(to, { asset })} /></Suspense>
        {snapshot && <RecentActivity snapshot={snapshot} tokenId={session.tokenId} />}
      </section>
      {review ? <section aria-labelledby="operation-review-title">
        {review.kind === 'swap-fill' ? <SwapReviewTerms review={review} tokenId={session.tokenId} />
          : review.kind === 'swap-offer' ? <MakerReview review={review} tokenId={session.tokenId} />
          : ('assets' in review || 'asset' in review) && review.kind === 'send' ? <PrivateSendTerms review={review} tokenId={session.tokenId} />
          : 'assets' in review || 'asset' in review ? <PrivateAssetClaimTerms review={review} tokenId={session.tokenId} /> : <>
          <h2 id="operation-review-title">{review.kind === 'send' ? 'Review public transfer' : 'Review note claim'}</h2>
          <dl><dt>Amount</dt><dd><AssetAmount asset={{ faucetId: review.faucetId, amount: review.amount }} tokenId={session.tokenId} /></dd><dt>Recipient</dt><dd><code>{review.kind === 'send' ? review.recipient : session.address}</code></dd>
          {review.kind === 'claim' && <><dt>Note ID</dt><dd><code>{review.noteId}</code></dd></>}
          <dt>Fee</dt><dd><AssetAmount asset={{ faucetId: review.feeFaucetId, amount: review.fee }} tokenId={session.tokenId} /></dd>
          <dt>Proving</dt><dd>{(session.proving ?? proving) === 'local' ? 'This browser' : 'Remote prover'}</dd>
          {review.expiresAt !== undefined && <><dt>Approval expires at block</dt><dd>{review.expiresAt}</dd></>}</dl></>}
        {stale && <p role="alert">This approval window has closed. {replacement
          ? 'Keep the previous swap and check its status.'
          : resumeApproval ? <>Close the review and check the status of signed proposal <code>{review.id}</code>.</>
          : 'Cancel the review and check the account before continuing.'}</p>}
        <p><DownloadOperationHandle handle={review.operation} accountId={session.id}>Download reviewed operation handle</DownloadOperationHandle></p>
        {review.kind === 'swap-offer' && !resumeApproval && <p>Save and verify your private maker backup before your wallet signs.</p>}
        {resumeApproval && !stale && (view.restoredApprovalId === review.id
          ? <p role="status">Guardian has the recorded approval for <code>{review.id}</code>.{!replacement && ' Resume to continue with the existing signature.'}</p>
          : <p role="status">Your wallet signed proposal <code>{review.id}</code>. Guardian has not confirmed that it received the approval.{!replacement && ' Resume to continue with the same signature.'}</p>)}
        {replacement ? <div role="group" aria-labelledby="replace-swap-title">
          <h3 id="replace-swap-title">Replace saved swap tracking?</h3>
          <p>This tab tracks one swap. Authorizing this offer replaces the saved lookup for proposal <code>{replacement.proposalId}</code>.</p>
          <div className="actions"><button className="secondary" disabled={busy} onClick={() => keepPreviousSwap(review, replacement)}>Keep previous swap</button>
            <button disabled={approvalDisabled} onClick={() => authorize(review, replacement.proposalId)}>Replace and authorize</button></div>
        </div> : <div className="actions"><button disabled={approvalDisabled} onClick={() => authorize(review)}>{resumeApproval ? 'Resume signed approval' : 'Authorize with wallet'}</button>
          <button className="secondary" disabled={busy} onClick={() => {
            session.cancelReview(review.id);
            setView(v => ({ ...v, review: undefined, signedReviewId: undefined, restoredApprovalId: undefined }));
          }}>{resumeApproval && stale ? 'Close' : 'Cancel'}</button></div>}
      </section> : <>
        <section><h2>Send USDCx</h2><form onSubmit={send}>
          <label>Recipient Miden address<input name="recipient" placeholder="mtst1…" autoComplete="off" disabled={!canPrepare} required /></label>
          <label>Amount in USDCx<input name="amount" inputMode="decimal" placeholder="1.00" disabled={!canPrepare} required /></label>
          <button disabled={!canPrepare}>Review transfer</button>
        </form></section>
        <FungibleSendForm disabled={!canPrepare} prepare={(to, assets) => preparePrivateSend(to, { assets })} />
        <FungibleClaimForm disabled={!canPrepare} prepare={prepareFungibleClaim} />
        <NonFungibleClaimForm key={session.id} accountId={session.id} signal={session.signal} disabled={!canPrepare} prepare={prepareNonFungibleClaim} />
        <SwapOfferForm disabled={!canPrepare} prepare={prepareSwap} />
        <MakerForm disabled={!canPrepare} tokenId={session.tokenId} prepare={createOffer} />
        <MakerRecovery disabled={busy} canClaim={canPrepare} tokenId={session.tokenId} lookup={lookupReturn} restore={restoreCreation}
          onSelect={selectRecovery} creation={submittedCreation ?? view.makerOperation} fileError={view.makerError}
          claimedNoteId={view.returnClaim && snapshot?.receipt?.proposalId === view.returnClaim.proposalId ? view.returnClaim.noteId : undefined}
          claim={claim} verifyCreation={verifyCreation} checked={view.checkedReturn} share={share} creationStatus={view.restoredCreation} />
        {view.makerOperation && <p><DownloadOperationHandle handle={view.makerOperation} accountId={session.id}>Download swap creation operation handle</DownloadOperationHandle></p>}
        <section><h2>Notes to claim</h2>
          {Boolean(snapshot?.notes.length) && <p>Approving a new claim shares the note with Guardian.</p>}
          {snapshot?.notes.length ? <ul>{snapshot.notes.map(note => <li key={note.id}>{note.visibility === 'private' ? 'Private note · ' : ''}{units(note.amount)} from <code>{note.sender}</code>{' '}
            <button disabled={!canPrepare} onClick={() => claim(note.id)}>Review claim</button>
          </li>)}</ul> : <p>{snapshot ? 'No claimable notes.' : 'Check status to load notes.'}</p>}
        </section>
      </>}
      {binding.current?.recallJournal && <RecallablePayments key={address + session.id} wallet={address} session={session} journal={binding.current.recallJournal}
        observedBlock={snapshot?.syncHeight} disabled={Boolean(stage || review)} canPrepare={canPrepare} onActiveChange={setRecallActive} />}
      <PrivateSendRecovery key={session.id} wallet={address} session={session} latest={view.latestSend} disabled={busy || Boolean(review)} restore={restorePrivateSend} />
      <FungibleClaimStatus session={session} handles={view.claimHandles ?? []} />
      <CandidateRecovery key={`${address}:${session.id}`} wallet={address} session={session} savedOperations={view.originalOperations} disabled={busy || Boolean(review)}
        canonicalNonce={snapshot?.guardian.nonce} runOwnerAction={action => run('Requesting candidate abandonment…', active => active === session ? action() : Promise.resolve())} />
    </>}
  </>;
}
