import { attachPaymentFrame, createPaymentJournal } from '@gotty/miden/dapp';
import { ApprovalPublicationError } from '@gotty/miden/miden/errors';
import { sender, recipient, issuer, native } from './accounts.js';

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
let reviewChanges;
let stopSharing, endWalletOnClose = false;
let holdLookup = false, releaseLookup;
let askBeforePreparing = false;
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

async function submitReviewedPayment(id, signal) {
  const rows = chain(), txId = word(500 + rows.length);
  await journal.onOperationUpdate({ ...outstanding.operation, txId, txExpiresAt: 60 }, signal);
  signal.throwIfAborted();
  rows.push({ proposalId: id, block: 29, txId });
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
    const nonce = effects.prepares.length + 1;
    const id = '0x' + Array.from(crypto.getRandomValues(new Uint8Array(32)), b => b.toString(16).padStart(2, '0')).join('');
    effects.prepares.push({ amount: String(options.amount), id });
    if (options.amount > 1_000n) throw Error('Insufficient synthetic account balance.');
    outstanding = { kind: 'send', visibility: 'public', id, recipient: recipient.address, faucetId: issuer.id, amount: options.amount,
      fee: 126n, feeFaucetId: native, operation: { version: 1, network: 'testnet', accountId: sender.id,
        guardianCommitment: word(17), nonce, scanFrom: 11, approvalExpiresAt: 43, proposalId: id } };
    if (reviewChanges) Object.assign(outstanding, reviewChanges);
    return outstanding;
  },
  cancelReview(id) {
    if (outstanding?.id === id) { effects.cancellations.push(id); outstanding = undefined; }
  },
  async authorize(id, signal) {
    signal?.throwIfAborted();
    if (outstanding?.id !== id) throw Error('Authorizing an unreviewed payment.');
    await journal.onOperationUpdate(outstanding.operation, signal);
    signal.throwIfAborted();
    effects.authorizations.push(id);
    if (interruptPublication) {
      signedId = id;
      throw new ApprovalPublicationError(id, Error('The publication response was lost.'));
    }
    await submitReviewedPayment(id, signal);
  },
  async resumeSignedApproval(id, signal) {
    signal.throwIfAborted();
    if (id !== signedId || id !== outstanding?.id) throw Error('A different approval was requested.');
    effects.resumed.push(id);
    await submitReviewedPayment(id, signal);
  },
  async getOperationStatus(handle) {
    effects.statusReads++;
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
  changeReview(terms) { reviewChanges = terms; },
  observedOnChain() { return chain().length; },
  loseNextResponse() { loseFinalResponse = true; },
  interruptSignedPublication() { interruptPublication = true; },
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
