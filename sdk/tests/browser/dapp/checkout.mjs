import assert from 'node:assert/strict';
import { issuer, recipient, sender } from './accounts.js';

export async function testPayerSwitch(page, origins, frame, decide, checkout) {
  const react = checkout === 'React';
  const path = react ? 'adapter-checkout' : 'checkout';
  await page.addInitScript(config => Object.assign(window, config), {
    fixtureHost: origins.host, fixtureRecipient: recipient.id, fixtureFaucet: issuer.id,
  });
  await frame.goto(origins.merchant + '/react/' + path + '/index.html');
  await page.evaluate(() => {
    window.orderRequests = [];
    window.addEventListener('message', event => {
      const { protocol, method, requestId } = event.data;
      if (event.source === document.querySelector('#partner').contentWindow && protocol === 'gotty:payment' && requestId) {
        window.orderRequests.push([method, requestId]);
      }
    });
    window.lab.grantBeforeInclusion();
  });
  const button = name => frame.getByRole('button', { name, exact: true });
  const text = value => frame.getByText(value, { exact: true });
  const connect = button('Connect payment host');
  const pay = button(react ? 'Pay for day pass' : 'Request payment');
  const check = button(react ? 'Check invoice status' : 'Check payment status');
  const resume = button(react ? 'Resume this invoice' : 'Resume this request');
  await connect.click();
  await text(sender.address).waitFor();
  await pay.click();
  const { requestId, review } = await decide(page, 'payment', true);
  assert.equal(review.operation.accountId, sender.id);
  await frame.getByText(react ? /outcome is unverified/ : /no verified result/).waitFor();
  await text(requestId).waitFor();

  await page.evaluate(() => window.lab.grantOtherAccount());
  await connect.click();
  await text(recipient.address).waitFor();
  if (react) {
    await pay.waitFor();
    assert.equal(await frame.getByLabel('Saved invoices').count(), 0);
  } else {
    await frame.getByText(/Reconnect the account that started this purchase/).waitFor();
    assert.equal(await pay.isDisabled(), true);
  }
  for (const item of [text(sender.address), text(requestId), check, resume]) assert.equal(await item.isVisible(), false);
  const submitted = ['requestPayment', requestId];
  assert.deepEqual(await page.evaluate(() => window.orderRequests), [submitted]);

  await page.evaluate(() => window.lab.grantAgain());
  await connect.click();
  await text(sender.address).waitFor();
  await text(requestId).waitFor();
  assert.equal(await resume.isVisible(), false);
  await check.click();
  await text('0x' + (500).toString(16).padStart(64, '0')).waitFor();
  await text('29').waitFor();
  assert.deepEqual(await page.evaluate(() => window.orderRequests), [submitted, ['getPaymentStatus', requestId]]);
  const { prompts, authorizations, resumed } = await page.evaluate(() => window.lab.effects);
  assert.deepEqual(prompts, ['payment']);
  assert.deepEqual(authorizations, [review.id]);
  assert.deepEqual(resumed, []);
  assert.equal(await page.evaluate(() => window.lab.observedOnChain()), 1);
}
