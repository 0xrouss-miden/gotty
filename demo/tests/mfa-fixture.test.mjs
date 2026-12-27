import assert from 'node:assert/strict';
import test from 'node:test';
import { base32nopad } from '@scure/base';
import { assertSandbox, testAuthenticator, verifySigning } from '../scripts/mfa-fixture.mjs';

test('live MFA preflight requires an empty sandbox and both verification settings', () => {
  const mfa = { enabled: true, methods: [{ type: 'totp', enabled: true }],
    actions: [{ action: 'wallet.waas.sign', required: true }] };
  const projectSettings = { environmentName: 'sandbox', security: { mfa } };
  assertSandbox({ projectSettings });
  assert.throws(() => assertSandbox({ projectSettings, user: {} }));
  assert.throws(() => assertSandbox({ projectSettings: { ...projectSettings, environmentName: 'live' } }));
  for (const change of [{ enabled: false }, { methods: [] }, { actions: [] },
    { actions: [{ action: 'wallet.waas.sign', required: false }] }]) {
    assert.throws(() => assertSandbox({ projectSettings: { ...projectSettings, security: { mfa: { ...mfa, ...change } } } }));
  }
});

test('the disposable authenticator follows the RFC test vector and never reuses a time step', async () => {
  const seed = base32nopad.encode(new TextEncoder().encode('12345678901234567890'));
  const uri = 'otpauth://totp/test?secret=' + seed;
  let time = 31000;
  const next = await testAuthenticator(uri, () => time, async ms => { time += ms; });
  assert.equal(await next(), '287082');
  assert.equal(await next(), '359152');
  assert.equal(time, 61000);
  time = 31000;
  await assert.rejects(next());
  await assert.rejects(testAuthenticator(uri + '&digits=8'));
});

test('login alone cannot pass the signing test, which cancels first and verifies exactly one new signature', async () => {
  const calls = [];
  const signal = new AbortController().signal;
  const challenge = { method: 'totp', async verify() { calls.push('verified'); } };
  const next = async () => { calls.push('code'); return 'fixture'; };
  const session = { assertActive() { calls.push('active'); }, close() { calls.push('closed'); } };
  async function connect(step, sign) {
    calls.push('prompt');
    await step(challenge, signal);
    calls.push('sign');
    sign();
    return session;
  }
  assert.deepEqual(await verifySigning(connect, next), { canceled: 1, signingPromptsCompleted: 1, signatures: 1 });
  assert.deepEqual(calls, ['prompt', 'prompt', 'code', 'verified', 'sign', 'active', 'closed']);
  await assert.rejects(verifySigning(async () => session, next));
  await assert.rejects(verifySigning(async (step, sign) => { sign(); return connect(step, sign); }, next));
  await assert.rejects(verifySigning(async step => connect(step, () => {}), next));
  challenge.method = 'email';
  await assert.rejects(verifySigning(connect, next));
});
