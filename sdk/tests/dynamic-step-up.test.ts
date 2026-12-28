import assert from 'node:assert/strict';
import { test } from 'node:test';
import { verifyEmbeddedSignature, type StepUpChallenge } from '../src/evm/dynamic-step-up.ts';

function embeddedDialog() {
  const stop = new AbortController();
  const calls: string[] = [];
  const services = {
    signal: stop.signal,
    check() { stop.signal.throwIfAborted(); },
    passkey: async () => calls.push('passkey'),
    totp: async (code: string) => calls.push('totp ' + code),
    async sendEmail() { calls.push('send'); return async (code: string) => calls.push('email ' + code); },
  };
  const credentials = ['unsupported', 'email', 'totp', 'passkey'].map(format => ({ id: format, format }));
  return { stop, calls, services, requirement: { isRequired: true, credentials } };
}

test('embedded verification selects the recommended supported credential and waits for verification', async () => {
  for (const [defaultCredentialId, expected] of [['passkey', ['passkey']], ['totp', ['totp 123']], ['unsupported', ['send', 'email 123']]] as const) {
    const { requirement, services, calls } = embeddedDialog();
    let expired: StepUpChallenge | undefined;
    await verifyEmbeddedSignature({ ...requirement, defaultCredentialId }, { ...services, async onStepUp(challenge, signal) {
      expired = challenge;
      assert.equal(signal.aborted, false);
      if (challenge.method === 'email') {
        await assert.rejects(challenge.verify('123'), /Request a code/);
        await challenge.send!();
      } else assert.equal(challenge.send, undefined);
      await challenge.verify('123');
    } });
    assert.deepEqual(calls, expected);
    await assert.rejects(expired!.verify('123'), { name: 'AbortError' });
    assert.deepEqual(calls, expected);
  }
});

test('only the latest Dynamic email request can verify when send responses arrive out of order', async () => {
  const { requirement, services, calls } = embeddedDialog();
  let releaseFirst!: () => void;
  const firstResponse = new Promise<void>(resolve => { releaseFirst = resolve; });
  let count = 0;
  await verifyEmbeddedSignature(requirement, {
    ...services,
    async sendEmail() {
      const request = ++count;
      if (request === 1) await firstResponse;
      return async (code: string) => calls.push(request + ' ' + code);
    },
    async onStepUp(challenge) {
      const first = challenge.send!();
      await challenge.send!();
      releaseFirst();
      await first;
      await challenge.verify('123');
    },
  });
  assert.deepEqual(calls, ['2 123']);
});

test('resending a Dynamic code supersedes a pending verification', async () => {
  const { requirement, services } = embeddedDialog();
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  await assert.rejects(verifyEmbeddedSignature(requirement, {
    ...services,
    async sendEmail() { return () => pending; },
    async onStepUp(challenge) {
      await challenge.send!();
      const previous = challenge.verify('123');
      await challenge.send!();
      finish();
      await assert.rejects(previous, /latest code/);
    },
  }), /Complete Dynamic/);
});

test('embedded verification cannot proceed without the required handler, method or completed challenge', async () => {
  const { requirement, services, calls } = embeddedDialog();
  await verifyEmbeddedSignature({ ...requirement, isRequired: false }, services);
  await assert.rejects(verifyEmbeddedSignature(requirement, services), /onStepUp/);
  const empty = { ...services, onStepUp: async () => {} };
  await assert.rejects(verifyEmbeddedSignature({ ...requirement, credentials: [] }, empty), /no supported/);
  await assert.rejects(verifyEmbeddedSignature(requirement, empty), /Complete Dynamic/);
  assert.deepEqual(calls, []);
});

test('canceling an unanswered embedded prompt expires both email callbacks', async () => {
  const { stop, services, requirement, calls } = embeddedDialog();
  let prompt!: StepUpChallenge;
  const result = verifyEmbeddedSignature(requirement, { ...services, onStepUp(challenge) {
    prompt = challenge;
    return new Promise<void>(() => {});
  } });
  stop.abort();
  await assert.rejects(result, { name: 'AbortError' });
  await assert.rejects(prompt.send!(), { name: 'AbortError' });
  await assert.rejects(prompt.verify('123'), { name: 'AbortError' });
  assert.deepEqual(calls, []);
});
