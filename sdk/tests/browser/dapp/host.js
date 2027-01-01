import { attachPaymentFrame, createPaymentJournal, createPrivatePaymentOutbox } from '@gotty/miden/dapp';
import { ApprovalPublicationError, PrivateClaimUnavailableError, SpendingSignatureRejectedError, WalletRequestError } from '@gotty/miden/miden/errors';
import { sender, recipient, issuer, native } from './accounts.js';
import { offerId } from './swap-offer.js';
import { payoutId } from './payout.js';

const params = new URL(location.href).searchParams;
const merchantOrigin = params.get('merchant');
const thirdOrigin = params.get('third');
const lifetime = new AbortController();
const journal = createPaymentJournal();
const outbox = createPrivatePaymentOutbox();
const barriers = new Set();
const frame = document.querySelector('#partner');
const details = document.querySelector('output');
const effects = { requestReviews: [], prepares: [], authorizations: [], resumed: [], cancellations: [], prompts: [], statusReads: 0, fundingReads: [] };
let outstanding;
let respond;
let loseFinalResponse = false;
let spendingFailure;
let interruptPublication = false, signedId;
let lostReservationAt;
let reviewChanges;
let stopSharing, endWalletOnClose = false;
let holdLookup = false, releaseLookup, revokeAfterLookup = false;
let askBeforePreparing = false;
let privateSwaps = false;
let privateClaims = false, payoutUnavailable, otherExecutor = false;
let privateRecipient, saveOutput, loseFileAt;
let publicOutput;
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
  const row = { proposalId: id, block: 29, txId: otherExecutor ? word(900 + rows.length) : txId };
  if (outstanding.kind === 'swap-fill') {
    row.swap = { pay: String(outstanding.pay.amount), receive: String(outstanding.receive.amount), fee: String(outstanding.fee) };
  }
  if (outstanding.kind === 'claim') row.payout = { noteId: outstanding.noteId, amount: String(outstanding.amount), fee: String(outstanding.fee) };
  if (outstanding.kind === 'send' && outstanding.visibility === 'private') row.privateOutput = outstanding.noteId;
  rows.push(row);
  localStorage.setItem('mock-chain', JSON.stringify(rows));
  outstanding = undefined;
  // The node accepted the synthetic transaction, but this document never sees the response.
  if (loseFinalResponse) await new Promise(() => {});
}

async function preparePrivatePayment(options) {
  if (options.reusePendingProposal !== false || outstanding) throw Error('A checkout must prepare a new payment.');
  const { amount, to, faucetId, signal } = options;
  const granted = await options.confirmDisclosure({ action: 'send', accountId: sender.id, recipientId: to, faucetId, amount,
    guardian: { url: 'https://guardian.invalid', receives: 'payment-details-and-salt' },
    prover: { url: 'https://prover.invalid', receives: 'transaction-witness' }, validators: { receives: 'transaction-inputs' },
    rpc: { url: location.origin, receives: 'sync-queries-and-proven-transaction', noteLookup: 'output-note-id' } }, signal);
  if (!granted) throw Error('Permission required to prepare a private payment.');
  const M = await import('@miden-sdk/miden-sdk');
  const target = M.AccountId.fromHex(to), operation = nextOperation(), id = operation.proposalId;
  const storage = new M.NoteStorage(new M.FeltArray([target.suffix(), target.prefix(), new M.Felt(0n), new M.Felt(0n)]));
  const receiver = new M.NoteRecipient(new M.Word(new BigUint64Array([1n, 2n, 3n, BigInt(operation.nonce)])), M.NoteScript.p2id(), storage);
  const assets = new M.NoteAssets([new M.FungibleAsset(M.AccountId.fromHex(faucetId), amount)]);
  const metadata = new M.NoteMetadata(M.AccountId.fromHex(sender.id), M.NoteType.Private, M.NoteTag.withAccountTarget(target));
  const note = new M.Note(assets, metadata, receiver), noteId = note.id().toString();
  const bytes = M.NoteFile.fromOutputNote(M.OutputNote.full(note)).serialize();
  saveOutput = lifetime => options.saveNoteFile({ proposalId: id, noteId, senderId: sender.id, recipientId: to, faucetId, amount, bytes }, lifetime);
  outstanding = { kind: 'send', visibility: 'private', id, recipient: to, noteId, faucetId, amount, fee: 126n, feeFaucetId: native, operation };
  effects.prepares.push({ id, noteId });
  return outstanding;
}

const session = {
  id: sender.id, address: sender.address, signal: lifetime.signal, tokenId: native, balance: 1_000n,
  async getPublicPaymentOutput({ txId }) {
    const row = chain().find(record => record.txId === txId);
    return row && publicOutput ? { txId, block: row.block, noteId: publicOutput.id, bytes: Uint8Array.from(publicOutput.bytes) } : null;
  },
  async prepareSend(options) {
    if (!(options.signal instanceof AbortSignal)) throw Error('Checkout preparations must follow the grant lifetime.');
    if (options.visibility === 'private') return preparePrivatePayment(options);
    if (outstanding) throw Error('A previous payment is still in review.');
    if (options.visibility !== undefined && options.visibility !== 'public') throw Error('Unexpected note visibility.');
    if (![recipient.id, recipient.address].includes(options.to) || ![issuer.id, issuer.address].includes(options.faucetId)) throw Error('Unexpected recipient or issuer.');
    if (typeof options.amount !== 'bigint') throw Error('Expected base units.');
    const operation = nextOperation(), id = operation.proposalId;
    effects.prepares.push({ amount: String(options.amount), id });
    if (options.amount > this.balance) throw Error('Insufficient synthetic account balance.');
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
    const { Note, NoteFile } = await import('@miden-sdk/miden-sdk');
    const file = noteBytes[0] === 0x0a ? NoteFile.deserialize(noteBytes) : undefined;
    const note = file ? file.note() ?? file.noteDetails() : Note.deserialize(noteBytes);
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
    if (outstanding.visibility === 'private' && outstanding.kind === 'send') {
      await saveOutput(signal);
      if (loseFileAt === 'before-signature') await new Promise((resolve, reject) => {
        const request = indexedDB.deleteDatabase('gotty-private-payment-outbox-v1');
        request.onsuccess = resolve; request.onerror = () => reject(request.error);
      });
    }
    await clearJournalAt('before signature');
    if (lostReservationAt !== 'disconnected journal') await journal.onOperationUpdate(outstanding.operation, signal);
    if (verify) await verify(outstanding.operation, signal);
    signal.throwIfAborted();
    if (outstanding.kind === 'claim' && payoutUnavailable) throw new PrivateClaimUnavailableError(payoutUnavailable, outstanding.noteId);
    effects.authorizations.push(id);
    if (spendingFailure) {
      const phase = spendingFailure;
      spendingFailure = undefined;
      const rejected = new WalletRequestError('wallet_request_rejected', 4001, Error('Refused'));
      throw phase === 'offline' ? new SpendingSignatureRejectedError(id, rejected) : rejected;
    }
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
  async getPrivateSendReceipt({ operation, file }) {
    effects.fundingReads.push(operation.txId);
    const row = chain().find(row => row.proposalId === operation.proposalId && row.privateOutput === file.noteId);
    return row && loseFileAt !== 'unconfirmed' ? { noteId: file.noteId, txId: row.txId, block: row.block } : null;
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
function shareFrame(selected = session) {
  const hostJournal = { ...journal, async get(key) {
    const saved = await journal.get(key);
    if (holdLookup) await new Promise(resolve => { releaseLookup = resolve; });
    if (revokeAfterLookup) {
      revokeAfterLookup = false;
      // Revoke between the completed journal read and the wallet's asynchronous permission check.
      queueMicrotask(() => queueMicrotask(() => stopSharing()));
    }
    return saved;
  } };
  return attachPaymentFrame({ frame, expectedOrigin: merchantOrigin, session: selected, journal: hostJournal, publicPaymentOutput: !!publicOutput,
    onPreparationError(error) { effects.preparationError = error.message; },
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
    ...(privateRecipient && { privateP2idSend: {
      recipientId: privateRecipient, outbox,
      confirmDisclosure: (data, s) => prompt('send-disclosure', data, s),
      confirmPayment: (data, s) => prompt('private-payment', data, s),
      confirmDelivery: (data, s) => prompt('share-file', data, s),
    } }),
    onClose: () => { if (endWalletOnClose) lifetime.abort(); } });
}
window.lab = {
  grantBalances({ network, genesisCommitment, address, faucetId }) {
    const session = { network, genesisCommitment, id: sender.id, address, signal: lifetime.signal,
      async getFungibleBalances() {
        effects.balanceReads = (effects.balanceReads ?? 0) + 1;
        return [{ faucetId, amount: '18000001' }];
      } };
    stopSharing = attachPaymentFrame({ frame, expectedOrigin: merchantOrigin, session, network, signal: lifetime.signal,
      fungibleAssets: { confirmDisclosure: (request, signal) => prompt('balances', request, signal) } });
  },
  setPublicOutput(note) { publicOutput = note; },
  effects, ownsBarrier: id => barriers.has(id),
  async interruptIssuerDecoder() {
    const { AccountId } = await import('@miden-sdk/miden-sdk');
    const parse = AccountId.fromHex;
    AccountId.fromHex = hex => {
      if (hex !== issuer.id) return parse(hex);
      AccountId.fromHex = parse;
      throw new WebAssembly.RuntimeError('The issuer decoder was interrupted.');
    };
  },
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
  enablePrivateSends(to = recipient.id) { privateRecipient = to; },
  interruptPrivateFileAt(stage) { loseFileAt = stage; },
  savedDelivery(id) { return outbox.get({ origin: merchantOrigin, requestId: id, accountId: sender.id, network: 'testnet' }); },
  grantAgain() { stopSharing = shareFrame(); },
  grantBeforeInclusion() {
    // Both stores can charge the payer. This grant cannot yet see the receipt in the mock ledger.
    stopSharing = shareFrame({ ...session, balance: 10_000n, async getOperationStatus() { return { status: 'unknown' }; } });
  },
  grantOtherAccount() { stopSharing = shareFrame({ ...session, ...recipient }); },
  includeFromOtherExecutor() { otherExecutor = true; },
  payoutUnavailable(reason) { payoutUnavailable = reason; },
  changeReview(terms) { reviewChanges = terms; },
  observedOnChain() { return chain().length; },
  swapCharges() { return chain().flatMap(row => row.swap ? [row.swap] : []); },
  loseNextResponse() { loseFinalResponse = true; },
  rejectAt(phase) { spendingFailure = phase; },
  interruptSignedPublication() { interruptPublication = true; },
  loseReservationAt(step) { lostReservationAt = step; },
  pauseNextLookup() { holdLookup = true; },
  revokeAfterNextLookup() { revokeAfterLookup = true; },
  lookupHeld() { return Boolean(releaseLookup); },
  resumeLookup() { holdLookup = false; releaseLookup(); releaseLookup = undefined; },
  stopSharingAndReleaseLookup() { stopSharing(); this.resumeLookup(); },
  replaceGrantEndingSession() {
    endWalletOnClose = true;
    try { stopSharing = shareFrame(); return true; }
    catch (error) { if (!lifetime.signal.aborted) throw error; return false; }
  },
  navigate() { return load(frame, appUrl(thirdOrigin)); },
  revoke() { lifetime.abort(); },
};
