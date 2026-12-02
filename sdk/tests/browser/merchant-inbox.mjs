import assert from 'node:assert/strict';
import { issuer, recipient, sender } from './dapp/accounts.js';

export async function testMerchantInbox(page, origins, frame, decide) {
  // Model separate merchant deployments on the same origin, with the same browser storage.
  await page.addInitScript(host => {
    window.fixtureHost = host;
    window.fixtureRecipient = new URLSearchParams(location.search).get('pin');
  }, origins.host);
  async function open(path, pin) {
    await frame.goto(origins.merchant + '/react/' + path + '/index.html?mode=delivery&pin=' + pin);
    await page.evaluate(pin => {
      window.lab.enablePrivateSends(pin);
      window.lab.grantAgain();
    }, pin);
    await frame.getByRole('button', { name: 'Connect payment host' }).click();
  }
  const button = name => frame.getByRole('button', { name, exact: true });
  await open('adapter-checkout', recipient.id);
  await button('Pay privately for day pass').click();
  await decide(page, 'send-disclosure', true);
  const { requestId } = await decide(page, 'private-payment', true);
  await button('Receive private note').click();
  await decide(page, 'share-file', true);
  const acknowledged = frame.getByText('Saved and acknowledged by the wallet host', { exact: true });
  await acknowledged.waitFor();
  const original = await page.evaluate(async id => {
    const { file } = await window.lab.savedDelivery(id);
    return { noteId: file.noteId, bytes: Array.from(file.bytes) };
  }, requestId);

  await open('checkout', issuer.id);
  // The classic checkout enables its form only after reading this payer's saved files.
  await frame.locator('#request:enabled').waitFor();
  assert.equal(await frame.getByRole('button', { name: /^Download note / }).count(), 0);

  await open('adapter-checkout', issuer.id);
  const pay = button('Pay privately for day pass');
  await pay.waitFor();
  // Exercise an independently created invoice with the same UUID under a different recipient.
  await frame.evaluate(id => {
    const randomUUID = crypto.randomUUID;
    crypto.randomUUID = () => { crypto.randomUUID = randomUUID; return id; };
  }, requestId);
  await pay.click();
  await frame.getByText(requestId, { exact: true }).waitFor();
  await frame.getByText('Original not received', { exact: true }).waitFor();
  assert.equal(await button('Download saved note').count(), 0);

  await open('adapter-checkout', recipient.address);
  await acknowledged.waitFor();
  await frame.getByText(requestId, { exact: true }).waitFor();
  await frame.getByText(sender.address, { exact: true }).waitFor();
  const [download] = await Promise.all([page.waitForEvent('download'), button('Download saved note').click()]);
  assert.equal(download.suggestedFilename(), original.noteId + '.miden');
  const chunks = [];
  for await (const chunk of await download.createReadStream()) chunks.push(chunk);
  assert.deepEqual(Array.from(Buffer.concat(chunks)), original.bytes);
  assert.deepEqual(await page.evaluate(() => window.lab.effects.prompts), ['send-disclosure', 'private-payment', 'share-file']);
}
