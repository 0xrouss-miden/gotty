import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AccountSelectionRequiredError } from '../src/index.ts';
import { chooseAccount } from '../src/miden/accounts.ts';

const first = '0x9e7fe3f8af2284c129917616534fdf';
const second = '0xb9ed5b35ce20a1016f70b64e54aad7';
const signal = new AbortController().signal;

test('ambiguous recovery requires a choice and accepts only an offered account', async () => {
  const ids = [second, first];
  await assert.rejects(chooseAccount(ids, {}, signal), error =>
    error instanceof AccountSelectionRequiredError && error.accountIds.includes(first) && error.accountIds.includes(second));
  assert.equal(await chooseAccount(ids, { selectAccount: async () => second }, signal), second);
  assert.equal(await chooseAccount(ids, { accountId: first }, signal), first);
  await assert.rejects(chooseAccount(ids, { selectAccount: () => '0xdead' }, signal), /unavailable/);
  await assert.rejects(chooseAccount([first], { accountId: second }, signal), /unavailable/);
});

test('a host logout dismisses an unanswered account selection', async () => {
  const lifetime = new AbortController();
  const result = chooseAccount([first, second], { selectAccount: () => new Promise<string>(() => {}) }, lifetime.signal);
  lifetime.abort();
  await assert.rejects(result, { name: 'AbortError' });
});
