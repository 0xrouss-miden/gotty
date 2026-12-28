import { prepareArcDeposit } from '../../../bridge/src/index.ts';
import { arcFixture, depositHash, sender, recipient } from '../../../bridge/tests/arc-fixture.ts';
import { dynamicFixture } from './fixture.mjs';

export const arcKey = 'gotty:arc-testnet/v1/' + sender.toLowerCase() + '/' + recipient;
export const draft = prepareArcDeposit({ sender, recipient, amount: 1_000_000n });
export const delivered = { ...draft, deposit: { afterBlock: '11', hash: depositHash } };

export async function newArcFixture(t) {
  const { page, origin, button } = await dynamicFixture(t);
  page.setDefaultTimeout(7500);
  const prompts = () => page.evaluate(() => JSON.parse(sessionStorage.prompts ?? '[]'));
  await page.goto(origin + '?external&bridge');
  await button('Connect to Miden').click();
  await button('Fund account').click();
  await page.getByLabel('Amount (USDC)').fill('1');
  return { page, button, prompts };
}

export async function savedArcFixture(t, embedded = false) {
  const { page, origin, button, challenge, sign } = await dynamicFixture(t);
  page.setDefaultTimeout(10_000);
  const key = arcKey;
  await page.goto(origin + (embedded ? '?bridge' : '?external&bridge'));
  const prompts = () => page.evaluate(() => JSON.parse(sessionStorage.prompts ?? '[]'));
  async function claimFromDashboard(expected) {
    await button('Claim').click();
    await button('Authorize with wallet').click();
    await page.getByRole('alert').filter({ hasText: expected }).waitFor();
  }
  const dialog = page.getByRole('dialog', { name: 'Fund account' });
  async function seed(record = JSON.stringify(delivered)) {
    await page.evaluate(({ key, record, input }) => {
      localStorage.setItem(key, record);
      if (JSON.parse(record).deposit.hash) sessionStorage.deposited = 'yes';
      sessionStorage.depositData = input;
    }, { key, record, input: arcFixture().state.input });
    await button('Connect to Miden').click();
    await button('View deposit').click();
  }
  async function archive() {
    await button('Archive transfer').click();
    await button('Confirm archive').click();
    await button('Review deposit').waitFor();
  }
  async function resume() {
    await dialog.getByRole('button', { name: /Resume Arc Testnet USDC/ }).click();
  }
  return { page, key, button, dialog, prompts, claimFromDashboard, seed, archive, resume, challenge, sign };
}
