import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AccountSelectionRequiredError } from '../src/index.ts';
import { checkGuardianStatus, chooseAccount } from '../src/miden/account/open.ts';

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

test('self-executed sessions require a healthy testnet Guardian on a supported stable release with v2 grants', () => {
  const status = {
    version: '0.22.0', status: 'ok', environment: 'testnet',
    sessions: { requestAuthVersion: 2, maxTtlSeconds: 3600 },
  };
  for (const version of ['0.20.0', '0.20.10', '0.21.0', '0.21.1', '0.22.0', '0.22.10']) {
    assert.doesNotThrow(() => checkGuardianStatus({ ...status, version }));
  }
  for (const version of ['0.19.9', '0.20.01', '0.21.0-rc.1', '0.22.01', '0.22.0-rc.1', '0.23.0', '1.0.0']) {
    assert.throws(() => checkGuardianStatus({ ...status, version }), /stable Guardian/);
  }
  assert.throws(() => checkGuardianStatus({ ...status, environment: 'mainnet' }), /Testnet/);
  assert.throws(() => checkGuardianStatus({ ...status, status: 'down' }), /unavailable/);
  assert.throws(() => checkGuardianStatus({ ...status, sessions: undefined }), /v2/);
  assert.throws(() => checkGuardianStatus({ ...status, sessions: { ...status.sessions, requestAuthVersion: 1 } }), /v2/);
});
