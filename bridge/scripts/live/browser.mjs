// The same journal, receipt matching and claim recovery as the demo. No
// source or Miden RPC is mocked. The Dynamic fixture supplies its own wallet.
import { connectMiden, fromTypedDataSigner } from '@gotty/miden';
import { isIncludedReceipt, parseOperationHandle } from '@gotty/miden/operations';
import { directArc, fundingRoute } from '@gotty/bridge';
import {
  archiveFunding, archives, finishFunding, fundingKey, readFunding, restoreFunding, saveFunding, submitFunding,
} from '../../../demo/src/funding/transfer-journal.ts';
import { claimCheckpoint } from '../../../demo/src/funding/claim-journal.ts';
import { providerFor, trackFunding } from '../../../demo/src/funding/transfer-recovery.ts';
import { savedExecution, saveOperation } from '../../../demo/src/operation-store.ts';

let wallet, sender, key, panel, embedded;
export function useEmbeddedWallet(binding) {
  check(!wallet && !embedded);
  embedded = binding;
}
const checkpoint = 'testnet-run/';
async function load() {
  const snapshot = await readFunding(sender, wallet.id);
  check(!snapshot || snapshot.transfer);
  return snapshot;
}

function check(value) {
  if (!value) throw new Error('Testnet checkpoint mismatch.');
}

async function balance(faucet) {
  const snapshot = await wallet.refresh();
  const amount = snapshot.account.assets.find(a => a.kind === 'fungible' && a.issuerId === faucet)?.amount ?? 0n;
  return { amount, feeBalance: snapshot.balance, settled: !snapshot.pending &&
    snapshot.account.commitment === snapshot.guardian.commitment };
}

window.testnet = {
  async connect(address) {
    sender = address;
    const owner = checkpoint + address;
    const previous = localStorage.getItem(owner);
    const signer = embedded?.signer ?? fromTypedDataSigner({ address, async signTypedData(data, signal, beforePrompt) {
      signal.throwIfAborted();
      await beforePrompt?.();
      signal.throwIfAborted();
      return window.testSignature(data);
    } });
    check(signer.address.toLowerCase() === address.toLowerCase());
    wallet = await connectMiden({
      wallet: signer, signal: new AbortController().signal, accountId: previous ?? undefined, noteFaucets: 'all',
      reconnect: { profile: 'bridge-test-' + address, session: 'testnet' },
      async onOperationUpdate(handle, signal) {
        saveOperation(handle, signal);
        await window.testCheckpoint(handle.proposalId, handle.txId);
      },
    });
    check(wallet.tokenId === directArc.faucetId && (!previous || previous === wallet.id));
    key = fundingKey(address, wallet.id);
    localStorage.setItem(owner, wallet.id);
    return { id: wallet.id, restored: !!previous, ...await balance(wallet.tokenId) };
  },
  async review({ route, amount, save }) {
    const provider = await providerFor(route);
    const draft = await provider.quote({ route, amount, sender, recipient: wallet.id }, wallet.signal);
    const status = await provider.check(draft, wallet.signal);
    const current = await balance(fundingRoute(route).faucetId);
    if (save) {
      check(current.settled && ['approve', 'deposit'].includes(status.step));
      check(fundingRoute(route).faucetId === wallet.tokenId || current.feeBalance > 0n);
      await saveFunding(key, status.transfer, null, wallet.signal);
    }
    const fee = BigInt(provider.evidence(draft).forwardingFee ?? 0);
    return { step: status.step, output: BigInt(draft.output), fee, ...current };
  },
  async status() {
    const saved = await load();
    if (!saved) return { step: 'empty' };
    const status = await trackFunding(wallet, saved, wallet.signal);
    const current = status.transfer;
    return { route: current.route, amount: BigInt(current.amount), output: BigInt(current.output), step: status.step,
      message: status.message,
      approval: status.approvalHash, source: status.sourceHash, note: status.noteId, block: status.block,
      txId: status.receipt?.txId ?? status.midenTxId, included: status.receipt?.block };
  },
  async submit({ route, amount, step }) {
    const saved = await load();
    const current = saved?.transfer;
    check(current?.route === route && BigInt(current.amount) === amount && ['approve', 'deposit', 'allocate'].includes(step));
    const provider = await providerFor(route);
    const source = embedded?.source(current, step, key) ?? {
      async prepareWallet(from, signal, call) {
        signal.throwIfAborted();
        check(from.toLowerCase() === sender.toLowerCase() && call.chainId === fundingRoute(route).chain.id);
      },
      async send(call, signal, beforeBroadcast) {
        signal.throwIfAborted();
        const hash = await window.testSignSource(call, current);
        await beforeBroadcast(hash);
        signal.throwIfAborted();
        check(localStorage.getItem(key).includes(hash));
        return window.testBroadcast(hash);
      },
    };
    await submitFunding(key, saved, provider, step, { signal: wallet.signal, ...source });
  },
  async claim({ note, faucet, amount, settlement }) {
    const saved = await load();
    const status = await trackFunding(wallet, saved, wallet.signal);
    const current = status.transfer;
    check(fundingRoute(current.route).faucetId === faucet);
    if (settlement) {
      check(status.step === 'settled' && status.midenTxId === settlement && amount >= BigInt(current.output));
    } else {
      check(status.step === 'delivered' && status.noteId === note && BigInt(current.output) === amount);
    }
    const snapshot = await wallet.refresh();
    check(!snapshot.pending && snapshot.fungibleNotes.some(n =>
      n.id === note && n.amount === amount && n.faucetId === faucet && n.visibility === 'public'));
    const review = await wallet.prepareClaim(note, { faucetId: faucet });
    check(review.kind === 'claim' && review.visibility === 'public' && review.faucetId === faucet &&
      review.noteId === note && review.amount === amount && review.feeFaucetId === wallet.tokenId);
    let reservation;
    if (settlement) {
      // Epoch settlement is separate from the account's incoming note review.
      const id = checkpoint + note;
      check(!localStorage.getItem(id));
      localStorage.setItem(id, JSON.stringify(review.operation));
    } else {
      reservation = await claimCheckpoint(wallet, sender, review, wallet.signal);
      check(reservation?.withPrompt);
    }
    await window.testReview(review.id, review.fee);
    const authorize = () => wallet.authorize(review.id, wallet.signal, undefined, reservation?.verify);
    try {
      if (reservation) await reservation.withPrompt(authorize);
      else await authorize();
    } catch (error) {
      await reservation?.reject(error);
      // The test drops the submission reply. Recovery must have a saved
      // transaction before the test can continue without another signature.
      check(savedExecution(review.operation).txId);
    }
  },
  async payment(note) {
    const saved = parseOperationHandle(JSON.parse(localStorage.getItem(checkpoint + note)), wallet.id);
    const operation = savedExecution(saved);
    const result = await wallet.getOperationStatus(operation);
    if (result.status !== 'confirmed') return { step: result.status };
    check(isIncludedReceipt(operation, result.receipt));
    const { entries } = await wallet.getHistory({ limit: 50 });
    check(entries.some(row => row.status === 'canonical' && row.nonce === operation.nonce &&
      row.inputNotes.some(input => input.noteId === note)));
    return { step: 'claimed', txId: result.receipt.txId, block: result.receipt.block };
  },
  balance,
  async notes(faucet) {
    const snapshot = await wallet.refresh();
    return snapshot.fungibleNotes.filter(n => n.visibility === 'public' && n.faucetId === faucet);
  },
  async showPanel() {
    const [{ createRoot }, { createElement }, { default: FundAccount }] = await Promise.all([
      import('react-dom/client'), import('react'), import('../../../demo/src/funding/fund-account.tsx'),
    ]);
    panel = createRoot(document.body.appendChild(document.createElement('main')));
    const unexpected = () => { throw new Error('The recovery panel must be read-only.'); };
    panel.render(createElement(FundAccount, {
      wallet, binding: { selected: { address: sender } }, balance: (await wallet.refresh()).balance,
      open: true, paused: false, canClaim: true, show: unexpected, close: unexpected, claim: unexpected,
    }));
  },
  hidePanel() { panel.unmount(); },
  async archive(route) {
    const current = await load();
    check(current?.transfer.route === route);
    await archiveFunding(key, current, wallet.signal);
  },
  async restore(route) {
    const [item, extra] = archives(key).filter(entry => entry.route === route);
    check(item && !extra && !await load());
    await restoreFunding(sender, wallet.id, item, wallet.signal);
  },
  async finish() {
    const current = await load();
    const status = await trackFunding(wallet, current, wallet.signal);
    check(status.step === 'claimed');
    await finishFunding(key, status, wallet.signal);
  },
};
