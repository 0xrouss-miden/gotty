import { attachPaymentFrame, createPaymentJournal } from '@gotty/miden/dapp';
import { ApprovalPublicationError, PrivateClaimUnavailableError } from '@gotty/miden/miden/errors';
import { sender, recipient, issuer, native } from './accounts.js';
import { offerId } from './swap-offer.js';
import { payoutId } from './payout.js';

const params = new URL(location.href).searchParams;
const merchantOrigin = params.get('merchant');
const thirdOrigin = params.get('third');
const lifetime = new AbortController();
const journal = createPaymentJournal();
const barriers = new Set();
const frame = document.querySelector('#partner');
const details = document.querySelector('output');
const effects = { requestReviews: [], prepares: [], authorizations: [], resumed: [], cancellations: [], prompts: [], statusReads: 0 };
let outstanding;
let respond;
let loseFinalResponse = false;
let interruptPublication = false, signedId;
let lostReservationAt;
let reviewChanges;
let stopSharing, endWalletOnClose = false;
let holdLookup = false, releaseLookup;
let askBeforePreparing = false;
let privateSwaps = false;
let privateClaims = false, payoutUnavailable;
// A separate fake chain outlives documents. The SDK's journal must independently retain its handle.
const chain = () => JSON.parse(localStorage.getItem('mock-chain') ?? '[]');
const word = n => '0x' + n.toString(16).padStart(64, '0');

function prompt(kind, data, signal) {
  effects.prompts.push(kind);
  details.textContent = JSON.stringify(data, (_, v) => typeof v === 'bigint' ? String(v) : v);
  const choice = document.querySelector('#choice');
  choice.hidden = false;
  choice.dataset.kind = kind;
  return new Promise(resolve => {
    const finish = answer => {
      choice.hidden = true;
      signal?.removeEventListener('abort', cancel);
      respond = undefined;
      resolve(answer);
    };
    const cancel = () => finish(false);
    respond = finish;
    if (signal?.aborted) cancel();
    else signal?.addEventListener('abort', cancel, { once: true });
  });
}
document.querySelector('#yes').onclick = () => respond(true);
document.querySelector('#no').onclick = () => respond(false);
window.addEventListener('message', e => { if (typeof e.data?.fixtureBarrier === 'string') barriers.add(e.data.fixtureBarrier); });

function nextOperation() {
  const proposalId = '0x' + Array.from(crypto.getRandomValues(new Uint8Array(32)), b => b.toString(16).padStart(2, '0')).join('');
  return { version: 1, network: 'testnet', accountId: sender.id, guardianCommitment: word(17), nonce: effects.prepares.length + 1,
    scanFrom: 11, approvalExpiresAt: 43, proposalId };
}

async function clearJournalAt(step) {
  if (lostReservationAt !== step) return;
  lostReservationAt = undefined;
  await new Promise((resolve, reject) => {
    const clear = indexedDB.deleteDatabase('gotty-dapp-payments-v1');
    clear.onsuccess = resolve;
    clear.onerror = () => reject(clear.error);
  });
}

async function submitReviewedPayment(id, signal, verify) {
  const rows = chain(), txId = word(500 + rows.length);
  const handle = { ...outstanding.operation, txId, txExpiresAt: 60 };
  await clearJournalAt('after signature');
  if (lostReservationAt !== 'unsaved transaction') await journal.onOperationUpdate(handle, signal);
  if (verify) await verify(handle, signal);
  signal.throwIfAborted();
  const row = { proposalId: id, block: 29, txId };
  if (outstanding.kind === 'swap-fill') {
    row.swap = { pay: String(outstanding.pay.amount), receive: String(outstanding.receive.amount), fee: String(outstanding.fee) };
  }
  if (outstanding.kind === 'claim') row.payout = { noteId: outstanding.noteId, amount: String(outstanding.amount), fee: String(outstanding.fee) };
  rows.push(row);
  localStorage.setItem('mock-chain', JSON.stringify(rows));
  outstanding = undefined;
  // The node accepted the synthetic transaction, but this document never sees the response.
  if (loseFinalResponse) await new Promise(() => {});
}

const session = {
  id: sender.id, address: sender.address, signal: lifetime.signal, tokenId: native,
  async prepareSend(options) {
    if (outstanding) throw Error('A previous payment is still in review.');
    if (options.visibility !== undefined && options.visibility !== 'public') throw Error('Unexpected note visibility.');
    if (![recipient.id, recipient.address].includes(options.to) || ![issuer.id, issuer.address].includes(options.faucetId)) throw Error('Unexpected recipient or issuer.');
    if (typeof options.amount !== 'bigint') throw Error('Expected base units.');
    const operation = nextOperation(), id = operation.proposalId;
    effects.prepares.push({ amount: String(options.amount), id });
    if (options.amount > 1_000n) throw Error('Insufficient synthetic account balance.');
    outstanding = { kind: 'send', visibility: 'public', id, recipient: recipient.address, faucetId: issuer.id, amount: options.amount,
      fee: 126n, feeFaucetId: native, operation };
    if (reviewChanges) Object.assign(outstanding, reviewChanges);
    return outstanding;
  },
  async prepareSwapFill({ noteId, noteBytes, confirmDisclosure, signal, reusePendingProposal }) {
    if (outstanding || reusePendingProposal !== false) throw Error('A checkout must prepare its own swap.');
    const { NoteFile, NoteScript, NoteType, FungibleAsset, Word } = await import('@miden-sdk/miden-sdk');
    const note = NoteFile.deserialize(noteBytes).note();
    if (!note || noteId !== offerId || note.id().toString() !== noteId || note.metadata().noteType() !== NoteType.Private ||
        note.recipient().script().root().toHex() !== NoteScript.swap().root().toHex()) throw Error('Expected the original standard private SWAP.');
    const fields = note.recipient().storage().items(), [offered] = note.assets().fungibleAssets();
    const wanted = FungibleAsset.fromVaultEntry(Word.newFromFelts(fields.slice(0, 4)), Word.newFromFelts(fields.slice(4, 8)));
    const asset = value => ({ faucetId: value.faucetId().toString(), amount: value.amount() });
    const pay = asset(wanted), receive = asset(offered);
    const rpcUrl = location.origin + '/mock-rpc';
    const allowed = await confirmDisclosure({ action: 'swap-fill', accountId: sender.id, noteId, pay, receive,
      guardian: { url: 'https://guardian.invalid', receives: 'full-input-note' },
      rpc: { url: rpcUrl, receives: 'sync-queries-and-proven-transaction', noteLookup: 'input-note-id' },
      prover: { url: 'https://prover.invalid', receives: 'transaction-witness' }, validators: { receives: 'transaction-inputs' } }, signal);
    signal.throwIfAborted();
    if (!allowed) throw Error('Permission required to look up this private note.');
    // The test observes this RPC boundary from the browser. Note inclusion and the ledger are simulated.
    const result = await fetch(rpcUrl + '/' + noteId, { signal });
    if (!result.ok) throw Error('Offer not found in the local ledger.');
    const { paybackNoteId } = await result.json();
    const operation = nextOperation(), id = operation.proposalId;
    effects.prepares.push({ id, noteId });
    outstanding = { kind: 'swap-fill', id, operation, noteId, makerId: note.metadata().sender().toString(), pay, receive,
      paybackNoteId, paybackVisibility: 'private', fee: 126n, feeFaucetId: native, expiresAt: operation.approvalExpiresAt };
    return outstanding;
  },
  async preparePrivateClaim({ noteId, noteBytes, faucetId, amount, confirmDisclosure, signal, reusePendingProposal }) {
    if (outstanding || reusePendingProposal !== false || noteId !== payoutId) throw Error('Expected a separate review for this payout.');
    const { NoteFile } = await import('@miden-sdk/miden-sdk');
    const file = NoteFile.deserialize(noteBytes), note = file.note() ?? file.noteDetails();
    const [asset] = note.assets().fungibleAssets();
    if (asset.amount() !== amount || asset.faucetId().toString() !== faucetId) throw Error('Unexpected payout terms.');
    const rpcUrl = location.origin + '/mock-rpc';
    const granted = await confirmDisclosure({ action: 'claim', accountId: sender.id, recipientId: sender.id, faucetId, amount, noteId,
      guardian: { url: 'https://guardian.invalid', receives: 'full-input-note' }, rpc: { url: rpcUrl, receives: 'sync-queries-and-proven-transaction', noteLookup: 'input-note-id' },
      prover: { url: 'https://prover.invalid', receives: 'transaction-witness' }, validators: { receives: 'transaction-inputs' } }, signal);
    if (!granted) throw Error('Permission required to locate a payout note.');
    const response = await fetch(rpcUrl + '/' + noteId, { signal });
    if (!response.ok) throw Error('The local ledger is unavailable.');
    if (payoutUnavailable || chain().some(row => row.payout?.noteId === noteId)) throw new PrivateClaimUnavailableError(payoutUnavailable ?? 'consumed', noteId);
    const operation = nextOperation(), id = operation.proposalId;
    outstanding = { kind: 'claim', visibility: 'private', id, operation, noteId, senderId: recipient.id, recipientId: sender.id,
      faucetId, amount, fee: 126n, feeFaucetId: native, expiresAt: operation.approvalExpiresAt, ...reviewChanges };
    effects.prepares.push({ id, noteId });
    return outstanding;
  },
  cancelReview(id) {
    if (outstanding?.id === id) { effects.cancellations.push(id); outstanding = undefined; }
  },
  async authorize(id, signal, _progress, verify) {
    signal?.throwIfAborted();
    if (outstanding?.id !== id) throw Error('Authorizing an unreviewed payment.');
    await clearJournalAt('before signature');
    await journal.onOperationUpdate(outstanding.operation, signal);
    if (verify) await verify(outstanding.operation, signal);
    signal.throwIfAborted();
    if (outstanding.kind === 'claim' && payoutUnavailable) throw new PrivateClaimUnavailableError(payoutUnavailable, outstanding.noteId);
    effects.authorizations.push(id);
    if (interruptPublication) {
      signedId = id;
      throw new ApprovalPublicationError(id, Error('The publication response was lost.'));
    }
    await submitReviewedPayment(id, signal, verify);
  },
  async resumeSignedApproval(id, signal, _progress, verify) {
    signal.throwIfAborted();
    if (id !== signedId || id !== outstanding?.id) throw Error('A different approval was requested.');
    effects.resumed.push(id);
    if (outstanding.kind === 'claim' && payoutUnavailable) throw new PrivateClaimUnavailableError(payoutUnavailable, outstanding.noteId);
    await submitReviewedPayment(id, signal, verify);
  },
  async getOperationStatus(handle) {
    effects.statusReads++;
    await clearJournalAt('during recovery lookup');
    const receipt = chain().find(row => row.proposalId === handle.proposalId);
    if (!receipt) return { status: 'unknown' };
    return { status: 'confirmed', receipt: receipt.txId === handle.txId ? receipt : { proposalId: handle.proposalId } };
  },
};
function appUrl(origin, path = '/merchant.html') {
  const url = new URL(path, origin);
  url.searchParams.set('host', location.origin);
  return url.href;
}
async function load(child, url) {
  await new Promise(resolve => { child.addEventListener('load', resolve, { once: true }); child.src = url; });
}
function shareFrame() {
  const hostJournal = { ...journal, async get(key) {
    const saved = await journal.get(key);
    if (holdLookup) await new Promise(resolve => { releaseLookup = resolve; });
    return saved;
  } };
  return attachPaymentFrame({ frame, expectedOrigin: merchantOrigin, session, journal: hostJournal,
    reviewRequest(data, signal) {
      effects.requestReviews.push(data.requestId);
      return askBeforePreparing ? prompt('request', data, signal) : true;
    },
    confirmPayment: (data, s) => prompt('payment', data, s),
    confirmApprovalRetry: (data, s) => prompt('resume', data, s), signal: lifetime.signal,
    ...(privateSwaps && { privateSwapFill: {
      confirmDisclosure: (data, s) => prompt('swap-disclosure', data, s),
      confirmSwapFill: (data, s) => prompt('swap-fill', data, s),
      confirmApprovalRetry: (data, s) => prompt('swap-resume', data, s),
    } }),
    ...(privateClaims && { privateP2idClaim: {
      confirmDisclosure: (data, s) => prompt('claim-disclosure', data, s),
      confirmClaim: (data, s) => prompt('claim', data, s),
      confirmApprovalRetry: (data, s) => prompt('claim-resume', data, s),
    } }),
    onClose: () => { if (endWalletOnClose) lifetime.abort(); } });
}
window.lab = {
  effects, ownsBarrier: id => barriers.has(id),
  async start() {
    const redirect = params.has('redirect');
    await Promise.all([load(frame, appUrl(merchantOrigin, redirect ? '/redirect' : '/merchant.html')),
      load(document.querySelector('#sibling'), appUrl(merchantOrigin)), load(document.querySelector('#third'), appUrl(thirdOrigin))]);
    const share = document.querySelector('#share');
    share.onclick = () => {
      share.disabled = true;
      stopSharing = shareFrame();
    };
  },
  askBeforePreparing() { askBeforePreparing = true; },
  enablePrivateSwaps() { privateSwaps = true; },
  enablePrivateClaims() { privateClaims = true; },
  grantAgain() { stopSharing = shareFrame(); },
  payoutUnavailable(reason) { payoutUnavailable = reason; },
  changeReview(terms) { reviewChanges = terms; },
  observedOnChain() { return chain().length; },
  swapCharges() { return chain().flatMap(row => row.swap ? [row.swap] : []); },
  loseNextResponse() { loseFinalResponse = true; },
  interruptSignedPublication() { interruptPublication = true; },
  loseReservationAt(step) { lostReservationAt = step; },
  pauseNextLookup() { holdLookup = true; },
  lookupHeld() { return Boolean(releaseLookup); },
  stopSharingAndReleaseLookup() { stopSharing(); holdLookup = false; releaseLookup(); releaseLookup = undefined; },
  replaceGrantEndingSession() {
    endWalletOnClose = true;
    try { stopSharing = shareFrame(); return true; }
    catch (error) { if (!lifetime.signal.aborted) throw error; return false; }
  },
  navigate() { return load(frame, appUrl(thirdOrigin)); },
  revoke() { lifetime.abort(); },
};
