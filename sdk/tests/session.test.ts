import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GuardianHttpClient } from '@openzeppelin/guardian-client';
import { GuardianSession, WebCryptoSessionKey } from '@openzeppelin/miden-multisig-client';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { connectEvmSigner, fromTypedDataSigner, GuardianSessionEndedError } from '../src/index.ts';
import { createAccountAuthority } from '../src/miden/authority.ts';
import { AccountObserver } from '../src/miden/observer.ts';

const accountId = '0xb9ed5b35ce20a1016f70b64e54aad7';

async function connectedSigner() {
  const account = privateKeyToAccount(generatePrivateKey());
  const host = new AbortController();
  let signatures = 0;
  const wallet = fromTypedDataSigner({ address: account.address, signTypedData: data => {
    signatures++;
    return account.signTypedData(data);
  } });
  const binding = await connectEvmSigner({ wallet, signal: host.signal });
  const authority = createAccountAuthority(binding.signer, binding.assertActive, binding.signal);
  const guardian = new GuardianHttpClient('https://guardian.invalid');
  guardian.setSigner(authority.signer);
  return { authority, binding, guardian, host, signatures: () => signatures };
}

for (const reason of ['expired', 'revoked', 'rejected'] as const) {
  test(`an account watch ends once when its grant is ${reason}, without prompting the host wallet`, { timeout: 5000 }, async t => {
    const { authority, binding, guardian, host, signatures } = await connectedSigner();
    t.after(() => { authority.close(); binding.close(); });
    const code = reason === 'revoked' ? 'session_revoked' : 'authentication_failed';
    const transport = t.mock.method(globalThis, 'fetch', async () => Response.json({
      code, message: 'Grant no longer accepted.', meta: { retryable: false },
    }, { status: 401 }));
    const ttl = reason === 'expired' ? 10 : 3600;
    guardian.setSession(new GuardianSession(await WebCryptoSessionKey.generate(), binding.signer.commitment,
      Math.floor(Date.now() / 1000) + ttl, 'device', { onEnded: authority.onGrantEnded }));
    const observer = new AccountObserver(authority, () => guardian.getCanonicalNonce(accountId));
    const beforeRead = signatures(), errors: unknown[] = [];
    await new Promise<void>(resolve => observer.watch({
      onSnapshot: () => assert.fail('A lost grant cannot return a fresh account snapshot.'),
      onError: error => { errors.push(error); resolve(); },
    }));
    await observer.drain();
    await assert.rejects(observer.refresh(), GuardianSessionEndedError);
    assert.deepEqual(errors, [authority.signal.reason]);
    assert.equal(authority.signal.reason.reason, reason);
    assert.equal(transport.mock.callCount(), reason === 'expired' ? 0 : 1);
    assert.equal(signatures(), beforeRead);
    assert.equal(host.signal.aborted, false);
  });
}

test('a passive read blocks Guardian wallet fallback before invoking the signer', async t => {
  const { authority, binding, guardian, signatures } = await connectedSigner();
  t.after(() => binding.close());
  const transport = t.mock.method(globalThis, 'fetch', async () => Response.json({
    account_id: accountId, nonce: 4, commitment: `0x01${'00'.repeat(31)}`,
  }));
  const beforeRead = signatures();
  const observer = new AccountObserver(authority, () => guardian.getCanonicalNonce(accountId));
  await assert.rejects(observer.read(() => guardian.getCanonicalNonce(accountId)), /requires fresh Guardian authorization/);
  assert.equal(transport.mock.callCount(), 0);
  assert.equal(signatures(), beforeRead);
  // The explicitly wallet-authenticated call uses the signer once the passive read has ended.
  assert.equal((await guardian.getCanonicalNonce(accountId)).nonce, 4);
  assert.equal(signatures(), beforeRead + 1);
});

test('canceling an open transaction prompt drops the late signature and leaves the next review usable', async () => {
  const account = privateKeyToAccount(generatePrivateKey());
  const host = new AbortController();
  let opened!: (signal: AbortSignal) => void;
  let release!: () => void;
  const inWallet = new Promise<AbortSignal>(resolve => { opened = resolve; });
  const waiting = new Promise<void>(resolve => { release = resolve; });
  const wallet = fromTypedDataSigner({ address: account.address, async signTypedData(data, signal) {
    if (data.primaryType === 'MidenTransaction') {
      opened(signal);
      await waiting;
    }
    return account.signTypedData(data);
  } });
  const binding = await connectEvmSigner({ wallet, signal: host.signal });
  const authority = createAccountAuthority(binding.signer, binding.assertActive, binding.signal);
  const id = `0x01${'00'.repeat(31)}`;
  const operation = new AbortController();
  let received = 0;
  const approve = async () => { await authority.signer.signCommitment(id); received++; };
  const attempt = authority.approve(id, operation.signal, approve);
  const prompt = await inWallet;
  operation.abort();
  await assert.rejects(attempt, { name: 'AbortError' });
  assert.equal(prompt.aborted, true);
  release();
  await authority.approve(id, host.signal, approve);
  assert.equal(received, 1);
  assert.equal(binding.signal.aborted, false);
  binding.close();
});
