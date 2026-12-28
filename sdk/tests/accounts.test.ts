import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GuardianHttpError, type HistoryOptions } from '@openzeppelin/guardian-client';
import { AccountSelectionRequiredError, GuardianCompatibilityError, GuardianUnavailableError } from '../src/index.ts';
import { checkGuardianStatus, chooseAccount } from '../src/miden/account/open.ts';
import { createGuardianFixture } from './helpers/guardian-fixture.ts';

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

test('a newer empty Guardian tail stops preparation before a stale account can be used', async t => {
  const { session, guardianApi, state, maker, pay, listings } = await createGuardianFixture(t);
  const tail = t.mock.method(guardianApi, 'getStateTail', async () => ({
    state: { ...state, commitment: '0x' + '1'.repeat(64) }, queue: [], acceptsSubmissions: true,
  }));
  const before = listings.mock.callCount();
  const send = () => session.prepareSend({ to: maker.id().toString(), faucetId: pay.faucetId, amount: 1n });
  await assert.rejects(send(), { code: 'account_state_changed' });
  assert.equal(listings.mock.callCount(), before);
  tail.mock.restore();
  const review = await send();
  session.cancelReview(review.id);
});

test('a different account cannot supply the canonical nonce or the empty queue used to settle a payment', async t => {
  const { session, guardianApi, state, maker, pay, account, approvals } = await createGuardianFixture(t);
  const send = () => session.prepareSend({ to: maker.id().toString(), faucetId: pay.faucetId, amount: 1n });
  const head = t.mock.method(guardianApi, 'getCanonicalNonce', async () => ({
    accountId: first, nonce: Number(account.nonce().asInt()), commitment: state.commitment,
  }));
  await assert.rejects(send(), { code: 'account_state_changed' });
  head.mock.restore();
  const tail = t.mock.method(guardianApi, 'getStateTail', async () => ({
    state: { ...state, accountId: second }, queue: [], acceptsSubmissions: true,
  }));
  await assert.rejects(session.refresh(), { code: 'account_state_changed' });
  await assert.rejects(send(), { code: 'account_state_changed' });
  assert.equal(approvals.mock.callCount(), 0);
  tail.mock.restore();
  session.cancelReview((await send()).id);
});

test('history preserves opaque cursors and distinguishes missing history from an empty account', async t => {
  const { session, guardianApi, accountId } = await createGuardianFixture(t);
  const cursor = 'a+b/2=';
  const history = t.mock.method(guardianApi, 'getDeltaHistory', async (id: string, options: HistoryOptions) => {
    assert.equal(id, accountId);
    if (options.limit === 1) return { entries: [], nextCursor: cursor };
    assert.equal(options.limit, 500);
    assert.equal(options.cursor, cursor);
    return { entries: [] };
  });
  for (const limit of [0, 501, 1.2]) await assert.rejects(session.getHistory({ limit }), RangeError);
  assert.equal(history.mock.callCount(), 0);
  const page = await session.getHistory({ limit: 1 });
  assert.equal(page.nextCursor, cursor);
  assert.equal((await session.getHistory({ limit: 500, cursor: page.nextCursor })).nextCursor, undefined);
  const outage = new GuardianHttpError(503, 'Unavailable', 'Temporary failure');
  history.mock.mockImplementation(async () => { throw outage; });
  const expiresAt = Math.floor(Date.now() / 1000) + 3600;
  t.mock.method(guardianApi, 'getSession', () => ({ expiresAt }));
  const partial = await session.refresh();
  assert.equal(partial.historyUnavailable, true);
  assert.equal(partial.guardianSessionExpiresAt, expiresAt);
  assert.equal(partial.account.id, accountId);
  assert.deepEqual(partial.history, []);
  await assert.rejects(session.getHistory(), error => error === outage);
  const denied = new GuardianHttpError(403, 'Denied', 'Access denied');
  history.mock.mockImplementation(async () => { throw denied; });
  await assert.rejects(session.refresh(), error => error === denied);
  history.mock.mockImplementation(async () => ({ entries: [] }));
  const restored = await session.refresh();
  assert.equal(restored.historyUnavailable, undefined);
  assert.deepEqual(restored.history, []);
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
  for (const [reason, value] of [['version', '0.23.0'], ['environment', 'mainnet'], ['sessions', undefined]] as const) {
    assert.throws(() => checkGuardianStatus({ ...status, [reason]: value }),
      error => error instanceof GuardianCompatibilityError && error.code === 'guardian_incompatible' && error.reason === reason);
  }
  assert.throws(() => checkGuardianStatus({ ...status, status: 'down' }), GuardianUnavailableError);
});
