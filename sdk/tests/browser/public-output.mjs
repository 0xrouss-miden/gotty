import assert from 'node:assert/strict';
import { AccountId, Felt, FeltArray, FungibleAsset, Note, NoteAssets, NoteMetadata, NoteRecipient, NoteScript, NoteStorage, NoteTag, NoteType, Word } from '@miden-sdk/miden-sdk';
import { issuer, recipient, sender } from './dapp/accounts.js';

function paymentNote(amount) {
  const account = AccountId.fromHex(recipient.id);
  const storage = new NoteStorage(new FeltArray([account.suffix(), account.prefix(), new Felt(0n), new Felt(0n)]));
  const target = new NoteRecipient(new Word(new BigUint64Array([1n, 2n, 3n, 4n])), NoteScript.p2id(), storage);
  const assets = new NoteAssets([new FungibleAsset(AccountId.fromHex(issuer.id), amount)]);
  const metadata = new NoteMetadata(AccountId.fromHex(sender.id), NoteType.Public, NoteTag.withAccountTarget(account));
  const note = new Note(assets, metadata, target);
  return { id: note.id().toString(), bytes: Array.from(note.serialize()) };
}

export async function testPublicOutput(page, origins, partner, decide) {
  const wasm = [];
  page.on('request', request => {
    const url = new URL(request.url());
    if (url.origin === origins.merchant && url.pathname.endsWith('.wasm')) wasm.push(url.pathname);
  });
  const original = paymentNote(10n);
  await page.evaluate(note => window.lab.setPublicOutput(note), original);
  await partner.goto(origins.merchant + '/react/wallet.html?outputs&host=' + encodeURIComponent(origins.host));
  await page.getByRole('button', { name: 'Share Miden address' }).click();
  await partner.getByRole('button', { name: 'Connect wallet' }).click();
  await partner.getByText(sender.address, { exact: true }).waitFor();
  await partner.evaluate(terms => { window.purchase = window.checkoutWallet.requestSend(terms); },
    { senderAddress: sender.id, recipientAddress: recipient.id, faucetId: issuer.id, noteType: 'public', amount: 10 });
  await decide(page, 'payment', true);
  const txHash = await partner.evaluate(() => window.purchase);
  assert.deepEqual(wasm, []);
  const result = await partner.evaluate(async hash => {
    const { txHash, outputNotes: [note] } = await window.checkoutWallet.waitForTransaction(hash);
    try { return { txHash, bytes: Array.from(note.serialize()) }; } finally { note.free(); }
  }, txHash);
  assert.deepEqual(result, { txHash, bytes: original.bytes });
  assert.equal(wasm.length, 1);

  // A mistaken host can return a well-formed note and its matching ID for another amount.
  await page.evaluate(note => window.lab.setPublicOutput(note), paymentNote(9n));
  assert.deepEqual(await partner.evaluate(hash => window.checkoutWallet.waitForTransaction(hash)
    .then(() => 'accepted', error => ({ txHash: error.txHash, reason: error.reason })), txHash), { txHash, reason: 'unavailable' });
  assert.equal(await page.evaluate(() => window.lab.effects.authorizations.length), 1);
}
